export function buildCodecString(spsHeaderAndPayload: Uint8Array): string {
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
  let searchFrom = 2;
  while (searchFrom < len) {
    const pos = buf.indexOf(1, searchFrom);
    if (pos === -1 || pos + 1 >= len) break;
    if (buf[pos - 1] === 0 && buf[pos - 2] === 0) {
      const nalType = buf[pos + 1] & 0x1f;
      if (nalType === 7 && !spsBytes) spsBytes = buf.subarray(pos + 1);
      else if (nalType === 5) isKey = true;
      if (isKey && spsBytes) break;
      searchFrom = pos + 4;
      continue;
    }
    searchFrom = pos + 1;
  }
  return { isKey, spsBytes };
}
