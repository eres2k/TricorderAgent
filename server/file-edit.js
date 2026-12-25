/* file_edit: put new_string where old_string stands.

   - The new text is taken literally. String.replace() gives "$'", "$&" and "$$" a meaning of their own in the replacement:
     an edit with "'$' + price" put the rest of the file into the middle of the string and still reported ok.
   - A text that differs from the file only in its indentation, by the same amount on every line and at exactly one place, is
     placed there with the indentation of the file. Most refused edits are of this kind.
   - Any other mismatch is answered with the lines that are really there, so that the next call can be right. */
'use strict';

const indentOf = line => line.slice(0, line.length - line.trimStart().length);

function placesOf(lines, wanted) {
    const bare = lines.map(l => l.trim()), want = wanted.map(l => l.trim()), first = want.findIndex(Boolean), out = [];
    if (first < 0) return out;
    for (let at = first; at < bare.length; at++) if (bare[at] === want[first] && want.every((w, k) => bare[at - first + k] === w)) out.push(at - first);
    return out;
}

function shifted(current, before, after) {
    if (before.endsWith('\n') && after.endsWith('\n')) { before = before.slice(0, -1); after = after.slice(0, -1); } else if (before.endsWith('\n') !== after.endsWith('\n') && after) return null;
    const lines = current.split('\n'), was = before.split('\n'), now = after.split('\n'), places = placesOf(lines, was);
    if (places.length !== 1) return null;
    const start = places[0], pairs = was.map((l, k) => [l, lines[start + k]]).filter(([l]) => l.trim()).map(([a, b]) => [indentOf(a), indentOf(b)]);
    const inner = !!was[0].trim() && !pairs[0][0] && !!pairs[0][1];   // it began after the indentation of its first line
    let how = null, text = null;
    for (const [mine, real] of inner && pairs.length > 1 ? pairs.slice(1) : pairs) {
        const add = real.startsWith(mine), piece = add ? real.slice(mine.length) : mine.startsWith(real) ? mine.slice(real.length) : null;
        if (piece === null) return null;   // tabs here and spaces there
        const kind = piece ? (add ? 'add' : 'cut') : '';
        if (how === null) { how = kind; text = piece; } else if (how !== kind || text !== piece) return null;
    }
    const result = [];
    for (const [k, line] of now.entries()) {
        if (!line.trim()) result.push('');
        else if (k === 0 && inner && !indentOf(line)) result.push(pairs[0][1] + line);
        else if (how !== 'cut') result.push(text + line);
        else if (line.startsWith(text)) result.push(line.slice(text.length));
        else return null;
    }
    return { text: [...lines.slice(0, start), ...(after === '' ? [] : result), ...lines.slice(start + was.length)].join('\n'), from: start + 1, to: start + was.length };
}

function nearest(current, wantedText) {
    const lines = current.split('\n'), wanted = wantedText.replace(/^\n+|\n+$/g, '').split('\n'), at = new Map(), votes = new Map();
    lines.forEach((l, n) => { const k = l.trim(); if (k) at.set(k, [...(at.get(k) || []), n].slice(0, 40)); });
    wanted.forEach((l, k) => { for (const n of at.get(l.trim()) || []) votes.set(n - k, (votes.get(n - k) || 0) + l.trim().length); });
    const best = [...votes].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];
    const places = placesOf(lines, wanted);
    if (places.length > 1) return `Apart from the indentation it stands at ${places.length} places (lines ${places.slice(0, 6).map(p => p + 1).join(', ')}): add lines around it.`;
    if (!best || best[1] < 8) return '';
    const start = Math.max(0, best[0]), end = Math.min(lines.length, start + Math.min(Math.max(wanted.length, 3), 40)), missing = wanted.find(l => l.trim() && !at.has(l.trim()));
    return `The closest place is lines ${start + 1} to ${end}, which read:\n${lines.slice(start, end).join('\n')}${missing ? `\nNot in the file: ${missing.trim().slice(0, 160)}` : ''}`;
}

/** @returns {{text: string, replacements: number, note?: string}}; throws an Error that says what to do instead. */
function applyEdit(original, oldString, newString, replaceAll = false) {
    const count = oldString ? original.split(oldString).length - 1 : 0;
    if (count > 1 && !replaceAll) throw new Error(`old_string appears ${count} times; provide more context to make it unique, or set replace_all=true`);
    if (count) { const parts = original.split(oldString); return { text: parts.join(newString), replacements: count }; }
    const placed = !replaceAll && shifted(original, oldString, newString);
    if (placed) return { text: placed.text, replacements: 1, note: `old_string was indented differently from the file; lines ${placed.from} to ${placed.to} were replaced, with the indentation of the file.` };
    throw new Error(`old_string not found in file. ${nearest(original, oldString) || 'Read the file again; it may have changed.'}`);
}

module.exports = { applyEdit, shifted, nearest };
