// Write an uncompressed ZIP. The JPEGs are already compressed.
const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) {
    value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  }
  return value;
});

function checksum(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  return ~crc >>> 0;
}

function header(length, signature) {
  const bytes = new Uint8Array(length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, signature, true);
  return { bytes, view };
}

function fileFields(view, { offset, crc, length, nameLength }) {
  view.setUint16(offset, 20, true); // Minimum extractor version.
  view.setUint16(offset + 2, 0x0800, true); // UTF-8 names.
  view.setUint16(offset + 8, 0x0021, true); // DOS modification date, 1980-01-01.
  view.setUint32(offset + 10, crc, true);
  view.setUint32(offset + 14, length, true);
  view.setUint32(offset + 18, length, true);
  view.setUint16(offset + 22, nameLength, true);
}

export function studyZip(entries) {
  const contents = [];
  const directory = [];
  const encoder = new TextEncoder();
  let offset = 0;
  let directoryLength = 0;

  for (const { name, bytes } of entries) {
    const filename = encoder.encode(name);
    const fields = { crc: checksum(bytes), length: bytes.length, nameLength: filename.length };

    const local = header(30, 0x04034b50);
    fileFields(local.view, { ...fields, offset: 4 });
    contents.push(local.bytes, filename, bytes);

    const central = header(46, 0x02014b50);
    central.view.setUint16(4, 20, true);
    fileFields(central.view, { ...fields, offset: 6 });
    central.view.setUint32(42, offset, true);
    directory.push(central.bytes, filename);

    offset += local.bytes.length + filename.length + bytes.length;
    directoryLength += central.bytes.length + filename.length;
  }

  if (entries.length > 0xffff || offset + directoryLength > 0xffffffff) {
    throw new Error("Study archive is too large to export as a ZIP.");
  }
  const end = header(22, 0x06054b50);
  end.view.setUint16(8, entries.length, true);
  end.view.setUint16(10, entries.length, true);
  end.view.setUint32(12, directoryLength, true);
  end.view.setUint32(16, offset, true);
  return new Blob([...contents, ...directory, end.bytes], { type: "application/zip" });
}
