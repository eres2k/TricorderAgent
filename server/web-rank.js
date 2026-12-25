/* Local ranking of web search results by how much of the query they cover.
   Pure functions, no I/O.

   A metasearch mixes in results that match one word of the query. Sorted by
   query coverage the first result is relevant far more often, and a result
   that covers less than a third of the query is almost always off-topic. */
'use strict';

// Words that carry no topic: function words in English and German, and the
// date/recency words models add to every query ("latest news 2026"),
// which match any page that mentions a year.
const STOP = new Set((
    'the a an and or for with from what why how when who whom which this that these those are was were will would can could '
    + 'is be been of to in on at by as it its about into than then there their them they you your me my our we us not no do does did '
    + 'der die das den dem des ein eine einer eines einem einen und oder ist sind war waren wird werden wie wer wen wem wann warum wieso '
    + 'weshalb was welche welcher welches für mit von vom zum zur im in am an auf aus bei nach über unter zu nicht kein keine auch noch '
    + 'es er sie ihr ihre sein seine man mehr sehr so nur '
    + 'latest news new today aktuell aktuelle aktuellen aktuelles neueste neuesten heute nachrichten'
).split(' '));

function queryTerms(query) {
    const cleaned = String(query || '').toLowerCase()
        .replace(/\b(?:site|inurl|intitle|filetype):\S+/g, ' ')   // search operators are not topic words
        .replace(/["()]/g, ' ');
    const terms = cleaned.match(/[\p{L}\p{N}][\p{L}\p{N}_.+#-]*[\p{L}\p{N}+#]|[\p{L}\p{N}]{2,}/gu) || [];
    return [...new Set(terms.filter(t => t.length >= 2 && !STOP.has(t) && !/^20\d\d$/.test(t)))];
}

function haystack(result) {
    let url = String(result.url || '');
    try { url = decodeURIComponent(url); } catch { /* keep as written */ }
    return `${result.title || ''} ${result.snippet || ''} ${url.replace(/[/_.?=&+-]+/g, ' ')}`.toLowerCase();
}

// A term counts when it appears as written, or — for longer words — by its
// stem, so "wetters"/"wetter" and "emulators"/"emulator" still meet.
function covers(text, term) {
    if (text.includes(term)) return true;
    return term.length >= 6 && text.includes(term.slice(0, term.length - 2));
}

function coverage(terms, result) {
    if (!terms.length) return 1;
    const text = haystack(result);
    return terms.reduce((n, t) => n + (covers(text, t) ? 1 : 0), 0) / terms.length;
}

const KEEP = 1 / 3;   // below a third of the query a result is almost always off-topic
const GOOD = 0.5;     // results at or above half the query count as answering it

// Sort by coverage (stable: ties keep the engine's order) and drop the
// off-topic tail when at least three results clear the bar, so a vague query
// never ends up with fewer than three links.
function rankResults(query, results) {
    const terms = queryTerms(query);
    const scored = results.map((r, i) => ({ r, i, c: coverage(terms, r) }));
    scored.sort((a, b) => b.c - a.c || a.i - b.i);
    const kept = scored.filter(s => s.c >= KEEP).length >= 3 ? scored.filter(s => s.c >= KEEP) : scored;
    return {
        results: kept.map(s => s.r),
        dropped: scored.length - kept.length,
        good: scored.filter(s => s.c >= GOOD).length,
    };
}

module.exports = { queryTerms, coverage, rankResults, KEEP, GOOD };
