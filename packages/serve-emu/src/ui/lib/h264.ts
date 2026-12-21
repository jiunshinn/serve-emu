export function buildCodecString(spsHeaderAndPayload: Uint8Array): string {
  if (spsHeaderAndPayload.length < 4) {
    throw new RangeError("SPS payload shorter than 4 bytes");
  }
  const profile = spsHeaderAndPayload[1].toString(16).padStart(2, "0");
  const constraints = spsHeaderAndPayload[2].toString(16).padStart(2, "0");
  const level = spsHeaderAndPayload[3].toString(16).padStart(2, "0");
  return `avc1.${profile}${constraints}${level}`;
}

export type ScanResult = {
  isKey: boolean;
  spsBytes: Uint8Array | null;
};

export function scanAU(buf: Uint8Array): ScanResult {
  let isKey = false;
  let spsBytes: Uint8Array | null = null;
  const len = buf.length;
  let searchFrom = 0;
  while (searchFrom + 3 < len) {
    const pos = buf.indexOf(0, searchFrom);
    if (pos === -1 || pos + 3 >= len) break;
    if (buf[pos + 1] === 0 && buf[pos + 2] === 1) {
      const nalStart = pos + 3;
      const nalType = buf[nalStart] & 0x1f;
      if (nalType === 7 && !spsBytes && nalStart + 4 <= len) {
        spsBytes = buf.subarray(nalStart, nalStart + 4);
      } else if (nalType === 5) {
        isKey = true;
      }
      if (isKey && spsBytes) break;
      searchFrom = nalStart + 1;
      continue;
    }
    searchFrom = pos + 1;
  }
  return { isKey, spsBytes };
}
