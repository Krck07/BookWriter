import { zipSync, strToU8, type Zippable } from 'fflate';
import { uuidv7, type Doc, type DocBlock } from '@bookwriter/shared';
import { docToXhtml, escapeHtml } from './document';

export interface EpubSceneImage {
  id: string;
  afterBlockId: string;
  bytes: Uint8Array;
  mime: string;
  ext: string;
  alt?: string;
  caption?: string;
}

export interface EpubChapter {
  id: string;
  title: string;
  doc: Doc;
  images?: EpubSceneImage[];
}

export interface EpubBook {
  bookId: string;
  title: string;
  author?: string | null;
  language?: string;
  chapters: EpubChapter[];
  cover?: { bytes: Uint8Array; mime: string; ext: string } | null;
  modifiedAt?: Date;
  identifier?: string;
}

function xhtmlPage(title: string, body: string, extraHead = ''): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="en" lang="en">
<head>
<meta charset="utf-8"/>
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" type="text/css" href="styles.css"/>
${extraHead}
</head>
<body>
${body}
</body>
</html>`;
}

function renderBlock(block: DocBlock): string {
  return docToXhtml([block]);
}

export function buildEpub(book: EpubBook, opts: { warnings?: string[] } = {}): Uint8Array {
  const identifier = book.identifier ?? `urn:uuid:${uuidv7()}`;
  const language = book.language ?? 'en';
  const modified = (book.modifiedAt ?? new Date()).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const author = book.author?.trim() || 'Unknown Author';
  const chapterFiles: Array<{ id: string; href: string; title: string; xhtml: string }> = [];
  const imageItems: Array<{ id: string; href: string; mediaType: string }> = [];
  const usedImageIds = new Set<string>();
  const warnings: string[] = opts.warnings ?? [];

  book.chapters.forEach((ch, idx) => {
    const n = idx + 1;
    const fileId = `chap${n}`;
    const href = `chapters/ch${n}.xhtml`;
    const chImages = ch.images ?? [];
    const imageAfter = new Map<string, EpubSceneImage[]>();
    const orphans: EpubSceneImage[] = [];
    for (const img of chImages) {
      const exists = ch.doc.some((b) => b.id === img.afterBlockId);
      if (exists) {
        const arr = imageAfter.get(img.afterBlockId) ?? [];
        arr.push(img);
        imageAfter.set(img.afterBlockId, arr);
      } else {
        orphans.push(img);
      }
    }
    const figure = (img: EpubSceneImage) => {
      const imgId = `img-${img.id}`;
      if (!usedImageIds.has(imgId)) {
        const hrefImg = `images/${img.id}.${img.ext}`;
        usedImageIds.add(imgId);
        imageItems.push({ id: imgId, href: hrefImg, mediaType: img.mime });
      }
      const alt = escapeHtml(img.alt || 'Illustration');
      const caption = img.caption ? `<figcaption>${escapeHtml(img.caption)}</figcaption>` : '';
      return `<figure class="scene-image"><img src="../images/${escapeHtml(img.id)}.${escapeHtml(img.ext)}" alt="${alt}"/>${caption}</figure>`;
    };
    const parts: string[] = [];
    parts.push(`<section class="chapter" epub:type="chapter">`);
    parts.push(`<p class="chapter-kicker">Chapter ${n}</p>`);
    parts.push(`<h1 class="chapter-title">${escapeHtml(ch.title || `Chapter ${n}`)}</h1>`);
    for (const block of ch.doc) {
      parts.push(renderBlock(block));
      const imgs = imageAfter.get(block.id);
      if (imgs) for (const img of imgs) parts.push(figure(img));
    }
    for (const img of orphans) {
      warnings.push(`Image ${img.id} anchor missing; placed at end of chapter ${n}`);
      parts.push(figure(img));
    }
    parts.push('</section>');
    chapterFiles.push({
      id: fileId,
      href,
      title: ch.title || `Chapter ${n}`,
      xhtml: xhtmlPage(ch.title || `Chapter ${n}`, parts.join('\n')),
    });
  });

  if (chapterFiles.length === 0) {
    chapterFiles.push({
      id: 'chap1',
      href: 'chapters/ch1.xhtml',
      title: book.title,
      xhtml: xhtmlPage(book.title, `<section class="chapter"><h1 class="chapter-title">${escapeHtml(book.title)}</h1><p>This book has no chapters with content yet.</p></section>`),
    });
  }

  const coverExt = book.cover?.ext ?? 'png';
  const coverHref = book.cover ? `images/cover.${coverExt}` : null;

  const manifest: string[] = [
    `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`,
    `<item id="css" href="styles.css" media-type="text/css"/>`,
  ];
  if (coverHref) {
    manifest.push(`<item id="cover-page" href="cover.xhtml" media-type="application/xhtml+xml"/>`);
    manifest.push(`<item id="cover-image" href="${escapeHtml(coverHref)}" media-type="${escapeHtml(book.cover!.mime)}" properties="cover-image"/>`);
  }
  for (const ch of chapterFiles) manifest.push(`<item id="${escapeHtml(ch.id)}" href="${escapeHtml(ch.href)}" media-type="application/xhtml+xml"/>`);
  for (const img of imageItems) manifest.push(`<item id="${escapeHtml(img.id)}" href="${escapeHtml(img.href)}" media-type="${escapeHtml(img.mediaType)}"/>`);

  const spine: string[] = [];
  if (coverHref) spine.push(`<itemref idref="cover-page"/>`);
  for (const ch of chapterFiles) spine.push(`<itemref idref="${ch.id}"/>`);

  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="${escapeHtml(language)}">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="bookid">${escapeHtml(identifier)}</dc:identifier>
<dc:title>${escapeHtml(book.title || 'Untitled Book')}</dc:title>
<dc:creator>${escapeHtml(author)}</dc:creator>
<dc:language>${escapeHtml(language)}</dc:language>
<meta property="dcterms:modified">${modified}</meta>
</metadata>
<manifest>
${manifest.join('\n')}
</manifest>
<spine>
${spine.join('\n')}
</spine>
</package>
`;

  const navItems = chapterFiles
    .map((ch, i) => `<li><a href="${ch.href}">${escapeHtml(ch.title || `Chapter ${i + 1}`)}</a></li>`)
    .join('\n');
  const nav = xhtmlPage(
    book.title,
    `<nav epub:type="toc" id="toc"><h1>Contents</h1><ol>
${navItems}
</ol></nav>`,
  );

  const coverPage = coverHref
    ? xhtmlPage(
        book.title,
        `<section class="cover-page"><img src="${coverHref}" alt="${escapeHtml(book.title)} cover"/></section>`,
        `<style>body{margin:0;padding:0;text-align:center;background:#111;}img{max-width:100%;max-height:100vh;height:auto;display:block;margin:0 auto;}</style>`,
      )
    : null;

  const container = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>
`;

  const css = `@charset "utf-8";
body { font-family: Georgia, "Times New Roman", serif; line-height: 1.55; margin: 0 auto; max-width: 34em; padding: 1.2em; color: #1a1a1a; }
.chapter { page-break-before: always; }
.chapter-kicker { text-transform: uppercase; letter-spacing: 0.18em; font-size: 0.72em; color: #666; text-align: center; margin-top: 2.5em; margin-bottom: 0.4em; font-family: Arial, sans-serif; }
.chapter-title { text-align: center; font-weight: normal; font-size: 1.8em; margin: 0 0 1.6em; }
p { margin: 0 0 0.85em; text-indent: 0; }
blockquote { margin: 1em 2em; font-style: italic; color: #333; }
hr.scene-break { border: none; text-align: center; margin: 1.4em 0; }
hr.scene-break::after { content: "* * *"; letter-spacing: 0.5em; color: #555; }
figure.scene-image { margin: 1.4em 0; text-align: center; page-break-inside: avoid; }
figure.scene-image img { max-width: 100%; height: auto; }
figcaption { font-size: 0.8em; color: #666; margin-top: 0.3em; font-family: Arial, sans-serif; }
.cover-page { margin: 0; padding: 0; }
`;

  const files: Zippable = {};
  // mimetype must be first and stored uncompressed.
  files['mimetype'] = [strToU8('application/epub+zip'), { level: 0 }];
  files['META-INF/container.xml'] = strToU8(container);
  files['OEBPS/content.opf'] = strToU8(opf);
  files['OEBPS/nav.xhtml'] = strToU8(nav);
  files['OEBPS/styles.css'] = strToU8(css);
  if (coverPage && coverHref && book.cover) {
    files['OEBPS/cover.xhtml'] = strToU8(coverPage);
    files[`OEBPS/${coverHref}`] = book.cover.bytes;
  }
  for (const ch of chapterFiles) files[`OEBPS/${ch.href}`] = strToU8(ch.xhtml);
  for (const ch of book.chapters) {
    for (const img of ch.images ?? []) {
      files[`OEBPS/images/${img.id}.${img.ext}`] = img.bytes;
    }
  }
  return zipSync(files, { level: 6 });
}

export const EPUB_MIMETYPE = 'application/epub+zip';
