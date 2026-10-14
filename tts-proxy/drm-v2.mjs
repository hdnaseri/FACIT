// Port of DRM v2 from edge-tts 7.3.1
const WIN_EPOCH = 11644473600;
const S_TO_NS = 1e9;
const TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";

const _SHA256_INITIAL = [
  0x6A09E667, 0xBB67AE85, 0x3C6EF372, 0xA54FF53A,
  0x510E527F, 0x9B05688C, 0x1F83D9AB, 0x5BE0CD19
];

const _SHA256_STATE = [
  0xFD9FBEA2, 0x91243CE7, 0xBE499094, 0xCD2E1E0A,
  0x6C006F49, 0x04BD35AB, 0xFEB0A7E4, 0x03EFFBD2
];

const _SHA256_SCHEDULE = [
  0xEB24BF9E, 0x1558691F, 0xA0C09EE2, 0x0CFA32BA,
  0xA622EE8C, 0xD1DD9491, 0xC0DD25A0, 0xF9E70AB6,
  0xF0C31573, 0x7058CE4E, 0x7188E606, 0x00E5AB33,
  0xD258B060, 0x72766564
];

const _SHA256_ROUND_CONSTANTS = [
  0x428A2F98, 0x71374491, 0xB5C0FBCF, 0xE9B5DBA5, 0x3956C25B, 0x59F111F1, 0x923F82A4, 0xAB1C5ED5,
  0xD807AA98, 0x12835B01, 0x243185BE, 0x550C7DC3, 0x72BE5D74, 0x80DEB1FE, 0x9BDC06A7, 0xC19BF174,
  0xE49B69C1, 0xEFBE4786, 0x0FC19DC6, 0x240CA1CC, 0x2DE92C6F, 0x4A7484AA, 0x5CB0A9DC, 0x76F988DA,
  0x983E5152, 0xA831C66D, 0xB00327C8, 0xBF597FC7, 0xC6E00BF3, 0xD5A79147, 0x06CA6351, 0x14292967,
  0x27B70A85, 0x2E1B2138, 0x4D2C6DFC, 0x53380D13, 0x650A7354, 0x766A0ABB, 0x81C2C92E, 0x92722C85,
  0xA2BFE8A1, 0xA81A664B, 0xC24B8B70, 0xC76C51A3, 0xD192E819, 0xD6990624, 0xF40E3585, 0x106AA070,
  0x19A4C116, 0x1E376C08, 0x2748774C, 0x34B0BCB5, 0x391C0CB3, 0x4ED8AA4A, 0x5B9CCA4F, 0x682E6FF3,
  0x748F82EE, 0x78A5636F, 0x84C87814, 0x8CC70208, 0x90BEFFFA, 0xA4506CEB, 0xBEF9A3F7, 0xC67178F2
];

const _SHA256_ADJUSTMENT = 0xC9DC06A7;
const _SHA256_BLOCK_CONSTANTS = [
  ..._SHA256_ROUND_CONSTANTS.slice(0, 14),
  _SHA256_ADJUSTMENT,
  ..._SHA256_ROUND_CONSTANTS.slice(15)
];
const _SHA256_SIGMA0_ADJUSTMENT = 0x059C0B80;
const _SHA256_SIGMA1_ADJUSTMENT = 0x000B92C0;

const _CS64_COEFFICIENTS = [
  [0xE82E91B1, 0xB32700D0],
  [0x44DE24C6, 0x88DFF51D],
  [0x3BEB65BC, 0x29514038],
  [0xC89C5933, 0xB328CBDF],
  [0x8D1EC211, 0xD405B4D5],
  [0x314EF5D5, 0x26E55F3C],
  [0xE92491B1, 0x607801C6],
  [0xF0A5B9D5, 0x82B2C1FB],
  [0x06064CF3, 0xFA51A3DA],
  [0xDA79FA60, 0x207CC464],
  [0xBED20560, 0x3C3C74F3],
  [0x89F9C9F8, 0xD2D14B61],
  [0x35FA38C6, 0xBB04A2C1],
  [0xCB49E3C6, 0xC5626167],
];
const _CS64_FACTOR = 0x82893933;
const _CS64_ADJUSTMENT0 = 0xF2F90B1A;
const _CS64_ADJUSTMENT1 = 0x0B1A0000;

const _U32_MASK = 0xFFFFFFFFn;

function _rol16(value) {
  const v = BigInt(value) & _U32_MASK;
  return Number(((v << 16n) | (v >> 16n)) & _U32_MASK);
}

function _words_le4_even(data) {
  const rem = (4 - (data.length % 4)) % 4;
  const padded = rem ? Buffer.concat([data, Buffer.alloc(rem)]) : data;
  if (!padded.length) return [];
  const words = [];
  for (let i = 0; i < padded.length; i += 4) {
    words.push(padded.readUInt32LE(i));
  }
  if (words.length % 2 !== 0) words.push(0);
  return words;
}

function _sigma0(value) {
  const v = BigInt(value);
  return Number(((v >> 7n) ^ (v << 25n) ^ (v >> 18n) ^ (v << 14n) ^ (v >> 3n)) & _U32_MASK);
}

function _sigma1(value) {
  const v = BigInt(value);
  return Number(((v >> 17n) ^ (v << 15n) ^ (v >> 19n) ^ (v << 13n) ^ (v >> 10n)) & _U32_MASK);
}

function _sha256_rounds(state, words, first_round = 0) {
  let [a, b, c, d, e, f, g, h] = state.map(x => BigInt(x));
  const mask = _U32_MASK;
  const constants = (first_round === 14 ? _SHA256_BLOCK_CONSTANTS : _SHA256_ROUND_CONSTANTS).map(x => BigInt(x));
  const wordsB = words.map(x => BigInt(x));

  const aligned = Math.min(64, Math.ceil((first_round + 7) / 8) * 8);
  for (let index = first_round; index < aligned; index++) {
    const rot_e = e * 0x100000001n;
    const rot_a = a * 0x100000001n;
    const t1 = (h + ((rot_e >> 6n) ^ (rot_e >> 11n) ^ (rot_e >> 25n)) + (g ^ (e & (f ^ g))) + constants[index] + wordsB[index]);
    const t2 = ((rot_a >> 2n) ^ (rot_a >> 13n) ^ (rot_a >> 22n)) + ((a & b) | (c & (a | b)));
    [a, b, c, d, e, f, g, h] = [
      (t1 + t2) & mask,
      a,
      b,
      c,
      (d + t1) & mask,
      e,
      f,
      g
    ];
  }

  for (let index = aligned; index < 64; index += 8) {
    let rot_e = e * 0x100000001n;
    let rot_a = a * 0x100000001n;
    let t1 = (h + ((rot_e >> 6n) ^ (rot_e >> 11n) ^ (rot_e >> 25n)) + (g ^ (e & (f ^ g))) + constants[index] + wordsB[index]);
    d = (d + t1) & mask;
    h = (t1 + ((rot_a >> 2n) ^ (rot_a >> 13n) ^ (rot_a >> 22n)) + ((a & b) | (c & (a | b)))) & mask;

    rot_e = d * 0x100000001n;
    rot_a = h * 0x100000001n;
    t1 = (g + ((rot_e >> 6n) ^ (rot_e >> 11n) ^ (rot_e >> 25n)) + (f ^ (d & (e ^ f))) + constants[index + 1] + wordsB[index + 1]);
    c = (c + t1) & mask;
    g = (t1 + ((rot_a >> 2n) ^ (rot_a >> 13n) ^ (rot_a >> 22n)) + ((h & a) | (b & (h | a)))) & mask;

    rot_e = c * 0x100000001n;
    rot_a = g * 0x100000001n;
    t1 = (f + ((rot_e >> 6n) ^ (rot_e >> 11n) ^ (rot_e >> 25n)) + (e ^ (c & (d ^ e))) + constants[index + 2] + wordsB[index + 2]);
    b = (b + t1) & mask;
    f = (t1 + ((rot_a >> 2n) ^ (rot_a >> 13n) ^ (rot_a >> 22n)) + ((g & h) | (a & (g | h)))) & mask;

    rot_e = b * 0x100000001n;
    rot_a = f * 0x100000001n;
    t1 = (e + ((rot_e >> 6n) ^ (rot_e >> 11n) ^ (rot_e >> 25n)) + (d ^ (b & (c ^ d))) + constants[index + 3] + wordsB[index + 3]);
    a = (a + t1) & mask;
    e = (t1 + ((rot_a >> 2n) ^ (rot_a >> 13n) ^ (rot_a >> 22n)) + ((f & g) | (h & (f | g)))) & mask;

    rot_e = a * 0x100000001n;
    rot_a = e * 0x100000001n;
    t1 = (d + ((rot_e >> 6n) ^ (rot_e >> 11n) ^ (rot_e >> 25n)) + (c ^ (a & (b ^ c))) + constants[index + 4] + wordsB[index + 4]);
    h = (h + t1) & mask;
    d = (t1 + ((rot_a >> 2n) ^ (rot_a >> 13n) ^ (rot_a >> 22n)) + ((e & f) | (g & (e | f)))) & mask;

    rot_e = h * 0x100000001n;
    rot_a = d * 0x100000001n;
    t1 = (c + ((rot_e >> 6n) ^ (rot_e >> 11n) ^ (rot_e >> 25n)) + (b ^ (h & (a ^ b))) + constants[index + 5] + wordsB[index + 5]);
    g = (g + t1) & mask;
    c = (t1 + ((rot_a >> 2n) ^ (rot_a >> 13n) ^ (rot_a >> 22n)) + ((d & e) | (f & (d | e)))) & mask;

    rot_e = g * 0x100000001n;
    rot_a = c * 0x100000001n;
    t1 = (b + ((rot_e >> 6n) ^ (rot_e >> 11n) ^ (rot_e >> 25n)) + (a ^ (g & (h ^ a))) + constants[index + 6] + wordsB[index + 6]);
    f = (f + t1) & mask;
    b = (t1 + ((rot_a >> 2n) ^ (rot_a >> 13n) ^ (rot_a >> 22n)) + ((c & d) | (e & (c | d)))) & mask;

    rot_e = f * 0x100000001n;
    rot_a = b * 0x100000001n;
    t1 = (a + ((rot_e >> 6n) ^ (rot_e >> 11n) ^ (rot_e >> 25n)) + (h ^ (f & (g ^ h))) + constants[index + 7] + wordsB[index + 7]);
    e = (e + t1) & mask;
    a = (t1 + ((rot_a >> 2n) ^ (rot_a >> 13n) ^ (rot_a >> 22n)) + ((b & c) | (d & (b | c)))) & mask;
  }
  return [Number(a), Number(b), Number(c), Number(d), Number(e), Number(f), Number(g), Number(h)];
}

function _expand_sha256_schedule(words, first_word = 16) {
  const mask = _U32_MASK;
  for (let index = first_word; index < 64; index++) {
    const x = BigInt(words[index - 2]);
    const y = BigInt(words[index - 15]);
    const sigma1 = (x >> 17n) ^ (x << 15n) ^ (x >> 19n) ^ (x << 13n) ^ (x >> 10n);
    const sigma0 = (y >> 7n) ^ (y << 25n) ^ (y >> 18n) ^ (y << 14n) ^ (y >> 3n);
    const val = (sigma1 + BigInt(words[index - 7]) + sigma0 + BigInt(words[index - 16])) & mask;
    words.push(Number(val));
  }
}

function _sha256_init(data) {
  const mask = _U32_MASK;
  const words = new Array(14).fill(0);
  // data[:3] as big endian int
  let w14 = (data[0] << 16) | (data[1] << 8) | data[2];
  words.push(w14);
  // data[3:7] as big endian int
  let w15 = ((data[3] << 24) | (data[4] << 16) | (data[5] << 8) | data[6]) >>> 0;
  words.push(w15);

  for (let index = 16; index < 30; index++) {
    let value = _SHA256_SCHEDULE[index - 16];
    if (index - 2 >= 14) {
      value = (value + (index === 16 ? (_sigma1(words[index - 2]) ^ _SHA256_SIGMA1_ADJUSTMENT) : _sigma1(words[index - 2]))) >>> 0;
    }
    if (index - 7 >= 14) {
      value = (value + words[index - 7]) >>> 0;
    }
    if (index - 15 >= 14) {
      value = (value + (index === 29 ? (_sigma0(words[index - 15]) ^ _SHA256_SIGMA0_ADJUSTMENT) : _sigma0(words[index - 15]))) >>> 0;
    }
    words.push(value >>> 0);
  }

  const w28_sig1 = _sigma1(words[28]);
  const w15_sig0 = _sigma0(words[15]);
  const lastVal = ((BigInt(w28_sig1) + BigInt(words[23]) + BigInt(w15_sig0) + BigInt(words[14]) + BigInt(_SHA256_ADJUSTMENT) - BigInt(_SHA256_ROUND_CONSTANTS[14])) & mask);
  words.push(Number(lastVal));

  _expand_sha256_schedule(words, 31);
  const working = _sha256_rounds(_SHA256_STATE, words, 14);
  return _SHA256_INITIAL.map((x, i) => (x + working[i]) >>> 0);
}

function _sha256_digest(data) {
  if (data.length < 7) throw new Error("Token salt must contain at least seven bytes");
  const mask = _U32_MASK;
  const length = 57 + data.length;
  const padLen = (55 - length % 64 + 64) % 64;
  const bitLen = BigInt(length * 8);

  const bitBuf = Buffer.alloc(8);
  bitBuf.writeBigUInt64BE(bitLen, 0);

  const padded = Buffer.concat([
    data.subarray(7),
    Buffer.from([0x80]),
    Buffer.alloc(padLen),
    bitBuf
  ]);

  let state = _sha256_init(data.subarray(0, 7));
  for (let offset = 0; offset < padded.length; offset += 64) {
    const chunk = padded.subarray(offset, offset + 64);
    const words = [];
    for (let i = 0; i < 64; i += 4) {
      words.push(chunk.readUInt32BE(i));
    }
    _expand_sha256_schedule(words);
    const working = _sha256_rounds(state, words);
    state = state.map((x, i) => (x + working[i]) >>> 0);
  }

  const out = Buffer.alloc(32);
  for (let i = 0; i < 8; i++) {
    out.writeUInt32BE(state[i], i * 4);
  }
  return out;
}

function _cs64_digest(data, digest) {
  const mask = _U32_MASK;
  let key_a = BigInt(digest.readUInt32LE(0)) | 1n;
  let key_b = BigInt(digest.readUInt32LE(4)) | 1n;
  const factor = BigInt(_CS64_FACTOR);

  const factors = [
    (key_a * factor) & mask,
    (key_b * factor) & mask,
  ];

  const terms = _CS64_COEFFICIENTS.map(([coeff], idx) => {
    return Number((BigInt(coeff) * factors[idx % 2]) & mask);
  });
  const offsets = _CS64_COEFFICIENTS.map(([, off]) => off);

  const wordList = _words_le4_even(Buffer.concat([Buffer.from([0]), data]));
  for (let index = 0; index < wordList.length; index++) {
    const word = BigInt(wordList[index]);
    let term = (word * (index % 2 === 0 ? key_a : key_b)) & mask;
    let offset = (BigInt(_rol16(Number(word))) * (index % 2 === 0 ? 0xEF0569FBn : 0xC31713DBn)) & mask;
    if (index === 0) {
      term = (term + BigInt(_CS64_ADJUSTMENT0) * factors[0]) & mask;
      offset = (offset + BigInt(_CS64_ADJUSTMENT1)) & mask;
    }
    terms.push(Number(term));
    offsets.push(Number(offset));
  }

  let swap_acc = 0n;
  let swap_last = 0n;
  let state = 0n;
  let acc = 0n;

  for (let index = 0; index < terms.length; index += 2) {
    const x = BigInt(terms[index]);
    const y = BigInt(terms[index + 1]);

    let t = BigInt(_rol16(Number((BigInt(offsets[index]) + x) & mask)));
    let q = (t * 0x76F50F34n) & mask;
    swap_acc = (swap_acc + (BigInt(_rol16(Number(q))) * 0xC3EFEA97n + q)) & mask;

    t = BigInt(_rol16(Number((BigInt(offsets[index + 1]) + y) & mask)));
    q = (t * 0x1881CE3Cn) & mask;
    swap_last = (BigInt(_rol16(Number(q))) * 0x35BD1EC9n + q) & mask;
    swap_acc = (swap_acc + swap_last) & mask;

    state = (state * key_a + x) & mask;
    state = (BigInt(_rol16(Number(state))) * 0xCF98B111n) & mask;
    state = (BigInt(_rol16(Number(state))) * 0x87085B9Fn) & mask;
    state = (BigInt(_rol16(Number(state))) * 0x12CEB96Dn) & mask;
    state = (BigInt(_rol16(Number(state))) * 0x257E1D83n) & mask;
    acc = (acc + state) & mask;

    t = (state * key_b + y) & mask;
    t = (BigInt(_rol16(Number(t))) * 0xA27416F5n) & mask;
    t = (BigInt(_rol16(Number(t))) * 0xD38396FFn) & mask;
    state = (BigInt(_rol16(Number((BigInt(_rol16(Number(t))) * 0x7C932B89n) & mask))) * 0xBFA49F69n) & mask;
    acc = (acc + state) & mask;
  }

  return [
    Number(swap_last ^ state),
    Number(swap_acc ^ acc)
  ];
}

export function generateSecMsGecV2(unixTimestamp = null) {
  let ticks = unixTimestamp != null ? Number(unixTimestamp) : Date.now() / 1000;
  ticks += WIN_EPOCH;
  ticks -= ticks % 300;
  ticks *= S_TO_NS / 100;
  const strToHash = Buffer.from(`${ticks.toFixed(0)}${TRUSTED_CLIENT_TOKEN}`, "ascii");
  const digest = _sha256_digest(strToHash);
  const [cs0, cs1] = _cs64_digest(strToHash, digest);

  const csBuf = Buffer.alloc(8);
  csBuf.writeUInt32LE(cs0, 0);
  csBuf.writeUInt32LE(cs1, 4);

  return `${csBuf.toString("hex").toUpperCase()}-${digest.toString("hex").toUpperCase()}`;
}
