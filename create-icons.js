const zlib = require('zlib');
const fs = require('fs');

const crcTable = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  crcTable[i] = c;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4); crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crcBuf]);
}
function makePNG(size, drawFn) {
  const sig = Buffer.from([137,80,78,71,13,10,26,10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size,0); ihdr.writeUInt32BE(size,4);
  ihdr[8]=8; ihdr[9]=2;
  const rowSize = 1 + size * 3;
  const raw = Buffer.alloc(size * rowSize, 0);
  for (let y = 0; y < size; y++) {
    raw[y * rowSize] = 0;
    for (let x = 0; x < size; x++) {
      const [r,g,b] = drawFn(x,y,size);
      const o = y*rowSize+1+x*3;
      raw[o]=r; raw[o+1]=g; raw[o+2]=b;
    }
  }
  return Buffer.concat([sig, pngChunk('IHDR',ihdr), pngChunk('IDAT',zlib.deflateSync(raw)), pngChunk('IEND',Buffer.alloc(0))]);
}

function draw(x, y, size) {
  const cx=size/2, cy=size/2;
  const dx=x-cx, dy=y-cy;
  const dist=Math.sqrt(dx*dx+dy*dy);
  const r=size/2;
  const bg=[14,10,8], rust=[192,84,26];
  if (dist<=r*0.92 && dist>=r*0.78) return rust;
  if (dist<=r*0.22) return rust;
  const arm=size<=16?1.5:size<=48?2:4;
  if (dist>r*0.22 && dist<r*0.78 && (Math.abs(dx)<arm || Math.abs(dy)<arm)) return rust;
  return bg;
}

if (!fs.existsSync('icons')) fs.mkdirSync('icons');
fs.writeFileSync('icons/icon16.png', makePNG(16, draw));
fs.writeFileSync('icons/icon48.png', makePNG(48, draw));
fs.writeFileSync('icons/icon128.png', makePNG(128, draw));
console.log('Icons created! Now load the folder in Chrome as an unpacked extension.');
