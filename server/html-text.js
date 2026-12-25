/* HTML to text and structured data, by regular expressions and without
   dependencies. Good enough for most sites; fails gracefully on messy markup. */
'use strict';

function htmlAttributes(raw) {
    const attributes = Object.create(null);
    for (const match of String(raw).matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)) {
        attributes[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4];
    }
    return attributes;
}

// Above U+FFFF too: String.fromCharCode() turns an emoji into a wrong character.
function codePoint(n, fallback) {
    try { return n ? String.fromCodePoint(n) : fallback; } catch { return fallback; }
}

function htmlDecode(s) {
    if (!s) return '';
    return String(s)
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&apos;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/&#(\d+);/g, (all, n) => codePoint(parseInt(n, 10), all))
        .replace(/&#x([0-9a-f]+);/gi, (all, n) => codePoint(parseInt(n, 16), all))
        // Last, so that "&amp;lt;" stays the "&lt;" the page wants to show.
        .replace(/&amp;/g, '&');
}

function stripTags(html) {
    return htmlDecode(String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
}

// `(?=[\s>/])` ends a tag name: `\b` alone also matched web components such
// as <select-panel> and <nav-list> (a word boundary sits before the hyphen).
const TAG_END = '(?=[\\s>/])';

function scrubScripts(html) {
    return String(html || '')
        .replace(new RegExp(`<(script|style|noscript)${TAG_END}[^>]*>[\\s\\S]*?(?:<\\/\\1\\s*>|$)`, 'gi'), ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ');
}

// Remove every element of one tag, honouring nesting. An element whose close
// never comes loses only its opening tag. The old one-line pattern ran to the
// end of the document instead: on GitHub a <select-panel> opened that way
// erased the release notes behind it (178 readable characters of ~4,000).
function dropElements(html, tag, keep = () => false) {
    const re = new RegExp(`<(/?)${tag}${TAG_END}[^>]*>`, 'gi');
    let out = '', pos = 0, depth = 0, start = 0, m;
    while ((m = re.exec(html))) {
        if (!m[1]) { if (depth++ === 0) start = m.index; }
        else if (depth > 0 && --depth === 0) {
            const element = html.slice(start, re.lastIndex);
            out += html.slice(pos, start) + (keep(element) ? element : ' ');
            pos = re.lastIndex;
        }
    }
    return out + html.slice(pos);
}

function extractMeta(html) {
    const meta = { description: null, keywords: null, author: null, og: {}, twitter: {}, canonical: null };
    const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1];
    if (title) meta.title = stripTags(title);

    const metaRe = /<meta\b([^>]*)>/gi;
    let m;
    while ((m = metaRe.exec(html)) !== null) {
        const attrs = m[1];
        const name = (attrs.match(/\bname\s*=\s*["']([^"']+)["']/i) || [])[1];
        const prop = (attrs.match(/\bproperty\s*=\s*["']([^"']+)["']/i) || [])[1];
        const content = (attrs.match(/\bcontent\s*=\s*["']([^"']*)["']/i) || [])[1];
        if (!content) continue;
        const decoded = htmlDecode(content);
        const key = (name || prop || '').toLowerCase();
        if (!key) continue;
        if (key === 'description') meta.description = decoded;
        else if (key === 'keywords') meta.keywords = decoded;
        else if (key === 'author') meta.author = decoded;
        else if (key.startsWith('og:')) meta.og[key.slice(3)] = decoded;
        else if (key.startsWith('twitter:')) meta.twitter[key.slice(8)] = decoded;
    }

    const canonical = html.match(/<link[^>]+rel\s*=\s*["']canonical["'][^>]*href\s*=\s*["']([^"']+)["']/i);
    if (canonical) meta.canonical = htmlDecode(canonical[1]);
    return meta;
}

function extractHeadings(html, max = 60) {
    const headings = [];
    const re = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
    let m;
    while ((m = re.exec(html)) !== null && headings.length < max) {
        const text = stripTags(m[2]);
        if (text) headings.push({ level: parseInt(m[1], 10), text });
    }
    return headings;
}

function extractLinks(html, baseUrl, max = 80) {
    const links = [];
    const seen = new Set();
    const re = /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = re.exec(html)) !== null && links.length < max) {
        let href = htmlDecode(m[1]);
        if (!href || href.startsWith('#') || href.startsWith('javascript:')) continue;
        try { if (baseUrl) href = new URL(href, baseUrl).href; } catch { /* keep raw */ }
        if (seen.has(href)) continue;
        seen.add(href);
        const text = stripTags(m[2]).slice(0, 200);
        links.push({ href, text });
    }
    return links;
}

function extractImages(html, baseUrl, max = 40) {
    const images = [];
    const seen = new Set();
    const add = (raw, alt = '') => {
        if (!raw || images.length >= max) return;
        // A lazy-loading gallery parks a 1×1 GIF or an inline blur in src and
        // keeps the real photo in a data- attribute; neither placeholder is
        // worth handing to anyone.
        if (/^data:/i.test(raw)) return;
        let full = htmlDecode(raw.trim());
        try { if (baseUrl) full = new URL(full, baseUrl).href; } catch { /* keep it as written */ }
        if (seen.has(full)) return;
        seen.add(full);
        images.push({ src: full, alt: htmlDecode(alt) });
    };
    // The og:image IS the page's primary photo — the one a link preview shows.
    // On a listing page whose gallery is built by JavaScript it is frequently
    // the only image URL present in the HTML at all, which is why a scrape
    // that only read <img src> came back with nothing usable.
    const og = html.match(/<meta\b[^>]*?(?:property|name)\s*=\s*["']og:image(?::url)?["'][^>]*?content\s*=\s*["']([^"']+)["']/i)
        || html.match(/<meta\b[^>]*?content\s*=\s*["']([^"']+)["'][^>]*?(?:property|name)\s*=\s*["']og:image(?::url)?["']/i);
    if (og) add(og[1], 'og:image');

    const re = /<img\b[^>]*>/gi;
    let m;
    while ((m = re.exec(html)) !== null && images.length < max) {
        const tag = m[0];
        const alt = (tag.match(/\balt\s*=\s*["']([^"']*)["']/i) || [])[1] || '';
        // Real src first, then the attributes lazy loaders hide it behind,
        // then the smallest candidate in a srcset.
        const direct = (tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i) || [])[1];
        const lazy = (tag.match(/\bdata-(?:src|original|lazy(?:-src)?|image)\s*=\s*["']([^"']+)["']/i) || [])[1];
        const set = (tag.match(/\b(?:data-)?srcset\s*=\s*["']([^"']+)["']/i) || [])[1];
        const fromSet = set ? set.split(',')[0].trim().split(/\s+/)[0] : null;
        add(direct && !/^data:/i.test(direct) ? direct : (lazy || fromSet || direct), alt);
    }
    return images;
}

function extractTables(html, max = 20) {
    const tables = [];
    const tableRe = /<table\b[^>]*>([\s\S]*?)<\/table>/gi;
    let t;
    while ((t = tableRe.exec(html)) !== null && tables.length < max) {
        const inner = t[1];
        const captionMatch = /<caption\b[^>]*>([\s\S]*?)<\/caption>/i.exec(inner);
        const caption = captionMatch ? stripTags(captionMatch[1]) : null;

        const rows = [];
        const rowFlags = [];
        const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
        let r;
        while ((r = rowRe.exec(inner)) !== null) {
            const rowHtml = r[1];
            const cells = [];
            let hasTh = false;
            const cellRe = /<(t[hd])\b[^>]*>([\s\S]*?)<\/\1>/gi;
            let c;
            while ((c = cellRe.exec(rowHtml)) !== null) {
                if (c[1].toLowerCase() === 'th') hasTh = true;
                cells.push(stripTags(c[2]));
            }
            if (cells.length > 0) {
                rows.push(cells);
                rowFlags.push(hasTh);
            }
        }
        if (rows.length === 0) continue;

        let headers = null;
        let dataRows = rows;
        if (rowFlags[0]) {
            headers = rows[0];
            dataRows = rows.slice(1);
        }
        const colCount = rows.reduce((mx, row) => Math.max(mx, row.length), 0);
        tables.push({
            caption,
            headers,
            rows: dataRows,
            rowCount: dataRows.length,
            colCount,
        });
    }
    return tables;
}

function extractJsonLd(html, max = 10) {
    const results = [];
    const re = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(html)) !== null && results.length < max) {
        try { results.push(JSON.parse(m[1].trim())); }
        catch { /* malformed JSON-LD; skip */ }
    }
    return results;
}

function extractMainText(html, maxChars = 15000) {
    return htmlToReadableText(html, maxChars);
}

// Find the matching close rather than ending <main> at its first </article>.
// A capped response may lack its final close; its available content is useful.
function primaryContent(html) {
    const openings = new RegExp(`<(main|article|div|section)${TAG_END}([^>]*)>`, 'gi');
    let match;
    while ((match = openings.exec(html))) {
        const attributes = htmlAttributes(match[2]);
        if (!/^(main|article)$/i.test(match[1]) && attributes.role?.toLowerCase() !== 'main' && attributes.id !== 'apicontent') continue;
        const tags = new RegExp(`<(/?)${match[1]}${TAG_END}[^>]*>`, 'gi');
        tags.lastIndex = openings.lastIndex;
        let depth = 1, tag, end = html.length;
        while ((tag = tags.exec(html))) {
            depth += tag[1] ? -1 : 1;
            if (depth === 0) { end = tag.index; break; }
        }
        const content = html.slice(openings.lastIndex, end);
        if (stripTags(content).length > 200) return content;
    }
    return html;
}

// Aggressively reduce an HTML page to readable article text for LLM
// consumption. Strips the noise that bloats web_fetch/fact_check output and
// that the model otherwise complains about: scripts, stylesheets, the entire
// <head>, SVG icon path data, navigation/footer/cookie chrome, and forms.
// Prefers a <main>/<article> region when the page marks one up, and preserves
// paragraph breaks so the result reads as text rather than one giant line.
function htmlToReadableText(html, maxChars = 15000) {
    let h = String(html || '');

    // The <head> is pure meta/link/script/style boilerplate — drop it whole.
    h = h.replace(/<head\b[\s\S]*?(?:<\/head>|$)/gi, ' ');

    // Scripts, styles, noscript, HTML comments.
    h = scrubScripts(h);

    h = primaryContent(h);

    // Non-textual and page-chrome elements (content included).
    h = h.replace(new RegExp(`<svg${TAG_END}[\\s\\S]*?<\\/svg>`, 'gi'), ' ');
    for (const tag of ['nav', 'footer', 'aside', 'iframe', 'template', 'button', 'select']) h = dropElements(h, tag);
    // ASP.NET and similar sites wrap the whole page in one <form>: keep a
    // form that carries real text, drop search boxes and sign-up forms.
    h = dropElements(h, 'form', element => stripTags(element).length > 1500);

    // A data table row becomes one line, cells joined by " | ": some sites put a
    // newline inside every cell, and a row then read as nine lines without headers.
    // Splitting at the cell openings also covers cells without a closing tag. A row with a long cell is page
    // layout, not data: it keeps its paragraphs.
    h = h.replace(/<tr\b[^>]*>([\s\S]*?)(?:<\/tr\s*>|(?=<tr\b)|$)/gi, (row, inner) => {
        const cells = inner.split(/<t[hd]\b[^>]*>/i).slice(1).map(stripTags);
        if (!cells.length || cells.some(c => c.length > 300)) return row;
        const line = cells.join(' | ').replace(/^(?:\s*\|\s*)+|(?:\s*\|\s*)+$/g, '');
        return line ? `\n${line.replace(/&/g, '&amp;').replace(/</g, '&lt;')}\n` : '\n';
    });

    // Turn block-level boundaries into newlines before stripping tags so the
    // text keeps paragraph/heading/list structure instead of collapsing.
    h = h
        .replace(/<br\b[^>]*\/?>/gi, '\n')
        .replace(/<\/(p|div|section|article|h[1-6]|li|tr|ul|ol|table|blockquote)\s*>/gi, '\n');

    let text = htmlDecode(h.replace(/<[^>]+>/g, ' '));

    // Collapse runs of spaces and blank lines.
    text = text
        .replace(/[ \t\f\v]+/g, ' ')
        .replace(/ *\n */g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

    return text.length > maxChars ? text.substring(0, maxChars) + '\n[...truncated]' : text;
}

// Title, publication date and summary from the <head>, meta tags and JSON-LD —
// the parts htmlToReadableText drops with the <head>. A video page that
// renders in JavaScript still names its title and description here, and a
// dated article answers "is this current?" without reading the body.
function pageHeader(html) {
    const source = String(html || '');
    const head = (source.match(/<head\b[\s\S]*?(?:<\/head>|$)/i) || [''])[0];
    const metas = Object.create(null);
    for (const m of head.matchAll(/<meta\b([^>]*)>/gi)) {
        const a = htmlAttributes(m[1]);
        const key = String(a.property || a.name || a.itemprop || '').toLowerCase();
        if (key && a.content && !(key in metas)) metas[key] = htmlDecode(a.content).trim();
    }
    for (const m of source.matchAll(/<(?:meta|time)\b([^>]*\bitemprop\s*=\s*["']?date(?:Published|Modified)\b[^>]*)>/gi)) {
        const a = htmlAttributes(m[1]);
        const key = String(a.itemprop || '').toLowerCase();
        if (key && !(key in metas) && (a.content || a.datetime)) metas[key] = a.content || a.datetime;
    }
    const ld = Object.create(null);
    for (const item of extractJsonLd(source)) {
        for (const node of [].concat(item?.['@graph'] || item)) {
            if (!node || typeof node !== 'object') continue;
            for (const field of ['datePublished', 'dateModified', 'uploadDate', 'headline', 'name', 'description']) {
                if (typeof node[field] === 'string' && !ld[field]) ld[field] = node[field];
            }
        }
    }
    const clip = (v, n) => stripTags(String(v || '')).slice(0, n);
    const title = clip((source.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i) || [])[1], 200) || clip(metas['og:title'] || ld.headline || ld.name, 200);
    const published = clip(metas['article:published_time'] || metas.datepublished || ld.datePublished || ld.uploadDate, 40);
    const modified = clip(metas['article:modified_time'] || metas.datemodified || ld.dateModified || metas['og:updated_time'], 40);
    const summary = clip(metas['og:description'] || metas.description || metas['twitter:description'] || ld.description, 400);
    const lines = [];
    if (title) lines.push(`Title: ${title}`);
    if (published || modified) lines.push([published && `Published: ${published}`, modified && modified !== published && `Updated: ${modified}`].filter(Boolean).join(' · '));
    if (summary) lines.push(`Summary: ${summary}`);
    return lines.join('\n');
}

function scrapeHtml(html, { url = '', include = null, imageUrl = src => src } = {}) {
    const sections = include && Array.isArray(include) && include.length > 0
        ? new Set(include.map(s => String(s).toLowerCase()))
        : null;
    const want = (key) => !sections || sections.has(key);

    const out = { url };
    if (want('meta'))       out.meta     = extractMeta(html);
    if (want('headings'))   out.headings = extractHeadings(html);
    if (want('tables'))     out.tables   = extractTables(html);
    // Images before links: a tool result is cut at its end, and 80 links fill it.
    if (want('images'))     out.images   = extractImages(html, url).map(im => ({ ...im, embed: imageUrl(im.src) }));
    if (want('links'))      out.links    = extractLinks(html, url);
    if (want('jsonld'))     out.jsonLd   = extractJsonLd(html);
    if (want('text'))       out.text     = extractMainText(html);
    return out;
}

module.exports = {
    htmlAttributes, htmlDecode, stripTags, scrubScripts, extractMeta, extractHeadings, extractLinks,
    extractImages, extractTables, extractJsonLd, extractMainText, htmlToReadableText, pageHeader, scrapeHtml,
};
