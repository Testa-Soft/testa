import { promises as fs } from 'node:fs';
import { GoogleGenAI } from '@google/genai';
import { compressForAnalysis } from './src/cro/shared/image-compress.js';

const apiKey = process.env['GEMINI_API_KEY_NEW'];
if (!apiKey) {
  console.log('No GEMINI_API_KEY_NEW');
  process.exit(1);
}
const gemini = new GoogleGenAI({ apiKey });

async function test() {
  const buf = await fs.readFile('./storage/screenshots/69f1c488d8b34/pages/001-home/full.jpg');
  console.log('Screenshot size:', buf.length, 'bytes');
  const compressed = await compressForAnalysis(buf);
  console.log('Compressed size:', compressed.length, 'bytes');
  const base64 = compressed.toString('base64');
  console.log('Base64 length:', base64.length);

  console.log('Calling Gemini...');
  const response = await gemini.models.generateContent({
    model: 'gemini-2.5-flash',
    contents: [
      {
        parts: [
          { inlineData: { mimeType: 'image/jpeg', data: base64 } },
          { text: 'Describe what you see in this screenshot in 2 sentences.' },
        ],
      },
    ],
  });
  console.log('Response:', response.text?.slice(0, 300));
}

test().catch((err) => {
  console.error('FAILED:', err.message);
  if (err.cause) console.error('Cause:', err.cause);
});
