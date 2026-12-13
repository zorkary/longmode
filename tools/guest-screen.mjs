// Normalize each 8x8 glyph to a two-color mask, independent of text color.
function glyphRows({ rgba, width, height }) {
  if (width !== 640 || height !== 480 || rgba.length !== width * height * 4) {
    throw new Error('Unexpected guest display');
  }
  const rows = [];
  for (let y = 0; y < height; y += 8) {
    const row = [];
    for (let x = 0; x < width; x += 8) {
      const start = (y * width + x) * 4;
      let mask = '';
      for (let dy = 0; dy < 8; dy++) {
        for (let dx = 0; dx < 8; dx++) {
          const i = start + (dy * width + dx) * 4;
          mask += rgba[i] === rgba[start] && rgba[i + 1] === rgba[start + 1] &&
            rgba[i + 2] === rgba[start + 2] ? '0' : '1';
        }
      }
      row.push(mask.includes('1') ? mask : '');
    }
    rows.push(row);
  }
  return rows;
}

function learn(row, x, text, known) {
  const alphabet = new Map(known);
  const used = new Set(alphabet.values());
  for (let i = 0; i < text.length; i++) {
    const glyph = row[x + i], ch = text[i];
    if (glyph === undefined) return null;
    if (alphabet.has(ch)) {
      if (alphabet.get(ch) !== glyph) return null;
    } else {
      if (used.has(glyph)) return null;
      alphabet.set(ch, glyph);
      used.add(glyph);
    }
  }
  return alphabet;
}

export function findQuestion(frame, phrase, known = new Map([[' ', '']])) {
  for (const row of glyphRows(frame)) {
    for (const gap of ['', ' ']) {
      const text = phrase + gap + '(y or n)?';
      for (let x = 0; x <= row.length - text.length; x++) {
        if (!row[x] || row[x + phrase.length + gap.length + 2]) continue;
        const alphabet = learn(row, x, text, known);
        if (alphabet) return alphabet;
      }
    }
  }
  return null;
}

// The V5.03 startup pane prints the home directory, then the tour question.
// The question remains in the scrollback after dismissal. Match the home path
// below it against the earlier listing rather than assuming an idle CPU is ready.
export function bootScreen(frame) {
  if (frame.width !== 640 || frame.height !== 480) return 'booting';
  const rows = glyphRows(frame);
  const x = 1;
  for (let i = 0; i < rows.length; i++) {
    if (!rows[i][x]) continue;
    const tour = learn(rows[i], x, 'Take Tour(y or n)?', [[' ', '']]);
    if (!tour) continue;
    // "Directory" is an underlined link. Learn only the plain text after it.
    for (const header of rows.slice(0, i)) {
      const listing = learn(header, x + 'Directory'.length, ' of C:/Home', tour);
      if (!listing) continue;
      for (const line of rows.slice(i + 1, i + 4)) {
        if (learn(line, x, 'C:/Home>', listing)) return 'shell';
      }
      return 'tour';
    }
  }
  return 'booting';
}
