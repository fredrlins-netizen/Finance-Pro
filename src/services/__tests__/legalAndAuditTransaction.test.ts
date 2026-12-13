import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { and, eq, like } from 'drizzle-orm';
import { db, pool } from '../../db/index.ts';
import { auditLogs, clients, internalMessages, legalMovements, legalProcesses, units } from '../../db/schema.ts';
import { auditContextStorage } from '../../utils/auditContext.ts';
import { dispatchIviSectorNotification } from '../internalMessaging.ts';

test('transação única do módulo jurídico preserva audit_logs e internal_messages no commit e faz rollback total em falha', async () => {
  const tag = `TXLEG_${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  let unitId = 0;
  let clientId = 0;
  let processId = 0;

  try {
    const [unit] = await db
      .insert(units)
      .values({ code: tag, name: `Unidade Teste ${tag}`, city: 'São Paulo', state: 'SP', active: true })
      .returning();
    unitId = unit.id;

    const [client] = await db
      .insert(clients)
      .values({
        fullName: `Cliente ${tag}`,
        cpfCnpj: `999${Math.floor(10000000 + Math.random() * 89999999)}`,
        phone: '11999999999',
        unitId,
        status: 'ativo',
      })
      .returning();
    clientId = client.id;

    const [proc] = await db
      .insert(legalProcesses)
      .values({
        clientId,
        unitId,
        processNumber: `0000001-00.2026.8.26.${tag}`,
        courtName: 'TJSP',
        status: 'em_acompanhamento',
        hasUnreadMovement: false,
      })
      .returning();
    processId = proc.id;

    const auditCtx = {
      userId: null,
      userName: `Tester ${tag}`,
      unitId,
      method: 'POST',
      route: '/api/legal/escavador-sync',
      dbMutationsCount: 0,
      manualAuditLogged: false,
    };

    // 1. Rollback atômico em caso de falha no meio do fluxo
    await assert.rejects(
      () =>
        auditContextStorage.run(auditCtx, async () =>
          db.transaction(async (tx) => {
            await tx.insert(legalMovements).values({
              processId,
              source: 'escavador_webhook',
              originalDispatch: `Despacho rollback ${tag}`,
              iviTranslationPtBr: `Tradução rollback ${tag}`,
            });
            await dispatchIviSectorNotification(
              {
                targetSector: 'juridico',
                targetUnitId: unitId,
                relatedEntityType: 'legal_process',
                relatedEntityId: processId,
                subject: `[ROLLBACK ${tag}] Movimentação abortada`,
                body: 'Não deve persistir após rollback.',
              },
              tx
            );
            throw new Error('Falha simulada antes do commit');
          })
        ),
      /Falha simulada antes do commit/
    );

    const movsAfterRollback = await db.select().from(legalMovements).where(eq(legalMovements.processId, processId));
    assert.equal(movsAfterRollback.length, 0, 'movimentação não deve persistir após rollback');
    const msgsAfterRollback = await db
      .select()
      .from(internalMessages)
      .where(like(internalMessages.subject, `%${tag}%`));
    assert.equal(msgsAfterRollback.length, 0, 'notificação IVI não deve persistir após rollback');

    // 2. Commit atômico preserva movimentação, atualização do processo, internal_messages e audit_logs
    const committed = await auditContextStorage.run(auditCtx, async () =>
      db.transaction(async (tx) => {
        const [mov] = await tx
          .insert(legalMovements)
          .values({
            processId,
            source: 'escavador_webhook',
            originalDispatch: `Despacho commit ${tag}`,
            iviTranslationPtBr: `Tradução commit ${tag}`,
          })
          .returning();
        const [updatedProc] = await tx
          .update(legalProcesses)
          .set({ hasUnreadMovement: true, status: 'alerta_movimentacao', lastMovementAt: new Date() })
          .where(eq(legalProcesses.id, processId))
          .returning();
        const notification = await dispatchIviSectorNotification(
          {
            targetSector: 'juridico',
            targetUnitId: unitId,
            relatedEntityType: 'legal_process',
            relatedEntityId: processId,
            subject: `[COMMIT ${tag}] Nova movimentação Escavador`,
            body: 'Notificação gravada na mesma transação.',
          },
          tx
        );
        return { mov, updatedProc, notification };
      })
    );

    assert.equal(committed.updatedProc.hasUnreadMovement, true);
    assert.equal(committed.updatedProc.status, 'alerta_movimentacao');
    assert.ok(committed.notification?.id, 'notificação IVI deve ser criada');

    const persistedMsgs = await db
      .select()
      .from(internalMessages)
      .where(eq(internalMessages.id, committed.notification.id));
    assert.equal(persistedMsgs.length, 1, 'registro em internal_messages deve existir após commit');

    const persistedAudits = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.unitId, unitId), eq(auditLogs.userName, `Tester ${tag}`)));
    assert.ok(
      persistedAudits.length >= 1,
      'gatilhos de auditoria devem registrar as mutações da transação única em audit_logs'
    );
  } finally {
    if (processId) {
      await db.delete(legalMovements).where(eq(legalMovements.processId, processId)).catch(() => {});
      await db.delete(legalProcesses).where(eq(legalProcesses.id, processId)).catch(() => {});
    }
    if (unitId) {
      await db.delete(internalMessages).where(eq(internalMessages.targetUnitId, unitId)).catch(() => {});
      await db.delete(auditLogs).where(eq(auditLogs.unitId, unitId)).catch(() => {});
    }
    if (clientId) {
      await db.delete(clients).where(eq(clients.id, clientId)).catch(() => {});
    }
    if (unitId) {
      await db.delete(units).where(eq(units.id, unitId)).catch(() => {});
    }
    await pool.end();
  }
});
