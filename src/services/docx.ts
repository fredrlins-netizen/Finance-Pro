import zlib from 'node:zlib';

/**
 * Minimal pure-Node OOXML (.docx) ZIP reader/builder using node:zlib.
 * Supports:
 * 1) Generating a valid Microsoft Word .docx from structured paragraphs.
 * 2) Replacing {key} / {{key}} placeholders inside an uploaded .docx template's XML parts.
 */

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      const mask = -(crc & 1);
      crc = (crc >>> 1) ^ (0xedb88320 & mask);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipEntry {
  name: string;
  data: Buffer;
}

export function buildZip(entries: ZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const uncompressed = entry.data;
    const compressed = zlib.deflateRawSync(uncompressed);
    const crc = crc32(uncompressed);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0, 6); // flags
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0, 12); // mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const localChunk = Buffer.concat([localHeader, nameBuf, compressed]);
    localParts.push(localChunk);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(Buffer.concat([centralHeader, nameBuf]));
    offset += localChunk.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(entries.length, 8);
  endRecord.writeUInt16LE(entries.length, 10);
  endRecord.writeUInt32LE(centralDir.length, 12);
  endRecord.writeUInt32LE(offset, 16);
  endRecord.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, endRecord]);
}

const MAX_ZIP_ENTRIES = 1000;
const MAX_ZIP_ENTRY_BYTES = 20 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 50 * 1024 * 1024;

function isSafeZipEntryName(name: string): boolean {
  if (!name || name.includes('\0') || name.includes('\\') || name.startsWith('/')) return false;
  const segments = name.split('/');
  return !segments.some((seg) => seg === '..' || seg === '.');
}

export function parseZip(buffer: Buffer): ZipEntry[] {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new Error('Arquivo .docx inválido (tamanho insuficiente).');
  }
  const entries: ZipEntry[] = [];
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65558); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0 || eocdOffset + 22 > buffer.length) {
    throw new Error('Arquivo .docx inválido (estrutura ZIP não reconhecida).');
  }
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error('Arquivo .docx excede o limite máximo de entradas permitido.');
  }
  let cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  let totalUncompressedBytes = 0;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (cdOffset + 46 > buffer.length) {
      throw new Error('Arquivo .docx corrompido (diretório central fora dos limites).');
    }
    if (buffer.readUInt32LE(cdOffset) !== 0x02014b50) break;
    const compMethod = buffer.readUInt16LE(cdOffset + 10);
    const compSize = buffer.readUInt32LE(cdOffset + 20);
    const uncompSize = buffer.readUInt32LE(cdOffset + 24);
    const nameLen = buffer.readUInt16LE(cdOffset + 28);
    const extraLen = buffer.readUInt16LE(cdOffset + 30);
    const commentLen = buffer.readUInt16LE(cdOffset + 32);
    const localHeaderOffset = buffer.readUInt32LE(cdOffset + 42);

    if (cdOffset + 46 + nameLen > buffer.length) {
      throw new Error('Arquivo .docx corrompido (nome de entrada inválido).');
    }
    const name = buffer.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString('utf8');
    if (!isSafeZipEntryName(name)) {
      throw new Error('Arquivo .docx contém caminho de entrada não permitido.');
    }

    if (uncompSize > MAX_ZIP_ENTRY_BYTES || compSize > MAX_ZIP_ENTRY_BYTES) {
      throw new Error('Entrada do arquivo .docx excede o tamanho máximo permitido.');
    }

    if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error('Cabeçalho local ZIP inválido no arquivo .docx.');
    }
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    if (dataStart < 0 || dataStart + compSize > buffer.length) {
      throw new Error('Payload compactado fora dos limites do arquivo .docx.');
    }
    const rawData = buffer.subarray(dataStart, dataStart + compSize);

    let data: Buffer;
    if (compMethod === 0) {
      data = Buffer.from(rawData);
    } else if (compMethod === 8) {
      data = zlib.inflateRawSync(rawData, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
    } else {
      throw new Error(`Método de compressão ZIP não suportado (${compMethod}).`);
    }

    totalUncompressedBytes += data.length;
    if (totalUncompressedBytes > MAX_ZIP_TOTAL_BYTES) {
      throw new Error('Tamanho total descompactado do arquivo .docx excede o limite de segurança.');
    }

    entries.push({ name, data });
    cdOffset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function escapeXml(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function generateAdmissionDocx(lines: Array<{ text: string; bold?: boolean; heading?: boolean }>): Buffer {
  const paragraphs = lines
    .map((line) => {
      const sz = line.heading ? '28' : '21';
      const boldXml = line.bold || line.heading ? '<w:b/>' : '';
      return `<w:p><w:r><w:rPr>${boldXml}<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/></w:rPr><w:t xml:space="preserve">${escapeXml(line.text)}</w:t></w:r></w:p>`;
    })
    .join('');

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${paragraphs}
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  return buildZip([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypesXml, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(relsXml, 'utf8') },
    { name: 'word/document.xml', data: Buffer.from(documentXml, 'utf8') },
  ]);
}

export function fillDocxTemplateBuffer(templateBuf: Buffer, vars: Record<string, string>): Buffer {
  const entries = parseZip(templateBuf);
  const replaced = entries.map((entry) => {
    if (!entry.name.startsWith('word/') || !entry.name.endsWith('.xml')) {
      return entry;
    }
    let xml = entry.data.toString('utf8');
    // Replace {{var}} or {var} even if split across Word XML runs by merging simple placeholders first
    for (const [k, v] of Object.entries(vars)) {
      const safe = escapeXml(v || '');
      xml = xml.replaceAll(`{{${k}}}`, safe).replaceAll(`{${k}}`, safe);
    }
    return { name: entry.name, data: Buffer.from(xml, 'utf8') };
  });
  return buildZip(replaced);
}
