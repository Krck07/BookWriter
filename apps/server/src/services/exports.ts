import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  AppError,
  ExportRequestSchema,
  CoverLayoutSchema,
  nowMs,
  type Doc,
  type ImageKind,
} from '@bookwriter/shared';
import {
  buildEpub,
  buildPdf,
  readImageHeader,
  type EpubChapter,
  type PdfChapter,
} from '@bookwriter/core';
import type { AppContext } from '../context';
import type { Db } from '../db';
import type { JobContext } from '../jobs/types';
import { safeFileName, resolveWithin } from '../security/pathGuard';
import { assertBranchOwned, parseJson } from './util';

function timestampSlug(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export class ExportService {
  constructor(private ctx: AppContext) {}

  private db(): Db {
    return this.ctx.db;
  }

  startExport(bookId: string, rawInput: unknown) {
    const db = this.db();
    const input = ExportRequestSchema.parse(rawInput);
    const book = db.get<any>('SELECT * FROM books WHERE id = ?', [bookId]);
    if (!book) throw new AppError('not_found', 'Book not found');
    assertBranchOwned(db, bookId, input.branchId);
    if (input.chapterIds?.length) {
      for (const id of input.chapterIds) {
        const ch = db.get<any>('SELECT id FROM chapters WHERE id = ? AND branch_id = ?', [id, input.branchId]);
        if (!ch) throw new AppError('validation_failed', 'One or more selected chapters do not belong to this branch');
      }
    }
    const kind = input.format === 'epub' ? 'export_epub' : 'export_pdf';
    const { jobId, runId } = this.ctx.jobs.startJob({
      kind,
      lane: 'maintenance',
      payload: { bookId, ...input },
      task: kind,
      provider: 'local',
      model: null,
      promptTemplate: kind,
      promptVersion: 'v1',
      params: input as any,
      bookId,
      branchId: input.branchId,
    });
    return { jobId, runId };
  }

  async handleExportJob(jc: JobContext) {
    const db = this.db();
    const payload = jc.job.payload;
    const bookId: string = payload.bookId;
    const format: 'epub' | 'pdf' = payload.format;
    const book = db.get<any>('SELECT * FROM books WHERE id = ?', [bookId]);
    if (!book) throw new AppError('not_found', 'Book not found');
    jc.phase('preparing_context', 'Collecting chapters…');
    const branchId: string = payload.branchId;
    const filterIds: string[] | null = Array.isArray(payload.chapterIds) && payload.chapterIds.length ? payload.chapterIds : null;
    const rows = db.all<any>('SELECT * FROM chapters WHERE branch_id = ? ORDER BY order_index ASC', [branchId]);
    const warnings: string[] = [];
    const chapters: Array<{ row: any; doc: Doc; images: Array<{ id: string; afterBlockId: string; bytes: Uint8Array; mime: string; ext: string }> }> = [];
    for (const ch of rows) {
      if (filterIds && !filterIds.includes(ch.id)) continue;
      if (!ch.active_revision_id) {
        warnings.push(`Chapter ${ch.order_index}${ch.title ? ` (${ch.title})` : ''} skipped: no content yet.`);
        continue;
      }
      const rev = db.get<any>('SELECT doc_json FROM content_revisions WHERE id = ?', [ch.active_revision_id]);
      if (!rev) {
        warnings.push(`Chapter ${ch.order_index} skipped: active revision missing.`);
        continue;
      }
      const doc: Doc = parseJson(rev.doc_json, []);
      const blockIds = new Set(doc.map((b) => b.id));
      const images: Array<{ id: string; afterBlockId: string; bytes: Uint8Array; mime: string; ext: string }> = [];
      if (payload.includeImages !== false) {
        const imgRows = db.all<any>(
          "SELECT * FROM images WHERE chapter_id = ? AND kind = 'scene_insert' AND status = 'completed' AND archived_at IS NULL ORDER BY created_at ASC",
          [ch.id],
        );
        for (const img of imgRows) {
          const anchor = parseJson<any>(img.anchor_json, null);
          const blockId = anchor?.blockId;
          if (!blockId || !blockIds.has(blockId)) {
            warnings.push(`Skipped unattached scene image in chapter ${ch.order_index}.`);
            continue;
          }
          if (!img.file_path) continue;
          try {
            const full = resolveWithin(this.ctx.library.assetsDir, img.file_path);
            if (!existsSync(full)) {
              warnings.push(`Skipped missing image file for chapter ${ch.order_index}.`);
              continue;
            }
            const bytes = new Uint8Array(readFileSync(full));
            const info = readImageHeader(bytes);
            const mime = info.mime !== 'application/octet-stream' ? info.mime : img.mime || info.mime;
            if (mime === 'image/svg+xml') {
              warnings.push(`Skipped SVG scene image in chapter ${ch.order_index} (raster images only).`);
              continue;
            }
            if (format === 'pdf' && !['image/png', 'image/jpeg'].includes(mime)) {
              warnings.push(`Skipped ${mime} scene image in chapter ${ch.order_index} (PDF export supports PNG and JPEG only).`);
              continue;
            }
            const ext = info.ext !== 'bin' ? info.ext : img.file_path.split('.').pop() || info.ext;
            images.push({ id: img.id, afterBlockId: blockId, bytes, mime, ext });
          } catch {
            warnings.push(`Skipped unreadable image in chapter ${ch.order_index}.`);
          }
        }
      }
      chapters.push({ row: ch, doc, images });
    }
    if (!chapters.length) throw new AppError('validation_failed', 'No chapters with content to export.', { details: { warnings } });
    jc.progress({ stage: 'preparing_context', label: `Preparing ${chapters.length} chapter${chapters.length === 1 ? '' : 's'}…`, current: 0, total: chapters.length, fraction: 0.15 });

    // Cover data.
    let cover: any = null;
    if (payload.includeCover !== false) {
      const comp = db.get<any>('SELECT * FROM cover_compositions WHERE book_id = ? AND is_active = 1 LIMIT 1', [bookId]);
      if (comp) {
        const art = db.get<any>('SELECT * FROM images WHERE id = ?', [comp.art_image_id]);
        const rendered = comp.rendered_image_id ? db.get<any>('SELECT * FROM images WHERE id = ?', [comp.rendered_image_id]) : null;
        const layout = CoverLayoutSchema.parse(parseJson(comp.layout_json, {}));
        if (format === 'epub') {
          // EPUB covers must be raster: many readers and retail pipelines reject an SVG cover-image.
          // Use the raster cover art (not the SVG typography overlay used for PDF composition).
          for (const chosen of [art, rendered]) {
            if (!chosen || !chosen.file_path) continue;
            try {
              const bytes = new Uint8Array(readFileSync(resolveWithin(this.ctx.library.assetsDir, chosen.file_path)));
              const info = readImageHeader(bytes);
              const mime = chosen.mime || info.mime;
              if (mime === 'image/svg+xml' || info.ext === 'svg') continue;
              const ext = info.ext !== 'bin' ? info.ext : mime === 'image/jpeg' ? 'jpg' : 'png';
              cover = { bytes, mime, ext };
              break;
            } catch {
              warnings.push('Cover image file was missing; exported without cover.');
            }
          }
        } else if (art && art.file_path) {
          try {
            const bytes = new Uint8Array(readFileSync(resolveWithin(this.ctx.library.assetsDir, art.file_path)));
            cover = { bytes, mime: art.mime || readImageHeader(bytes).mime, layout };
          } catch {
            warnings.push('Cover art file was missing; exported without cover.');
          }
        }
      }
    }

    const exportsDir = join(this.ctx.library.exportsDir, bookId);
    mkdirSync(exportsDir, { recursive: true });
    const slug = safeFileName(book.title || 'book', 'book').replace(/\s+/g, '-').toLowerCase().slice(0, 60);
    const fileName = `${timestampSlug()}-${slug}.${format}`;
    const target = resolveWithin(exportsDir, fileName);
    const now = nowMs();
    jc.phase('applying', format === 'epub' ? 'Building EPUB…' : 'Rendering PDF…');
    let bytes: Uint8Array;
    let totalImages = 0;
    if (format === 'epub') {
      const epubChapters: EpubChapter[] = chapters.map(({ row, doc, images }, idx) => {
        totalImages += images.length;
        return {
          id: row.id,
          title: row.title || `Chapter ${idx + 1}`,
          doc,
          images: images.map((img) => ({ id: img.id, afterBlockId: img.afterBlockId, bytes: img.bytes, mime: img.mime, ext: img.ext, alt: `Illustration from chapter ${row.order_index}`, caption: '' })),
        };
      });
      bytes = buildEpub(
        {
          bookId,
          title: book.title || 'Untitled Book',
          author: book.author_name ?? undefined,
          language: 'en',
          chapters: epubChapters,
          cover,
          modifiedAt: new Date(now),
        },
        { warnings },
      );
    } else {
      const pdfChapters: PdfChapter[] = chapters.map(({ row, doc, images }, idx) => {
        totalImages += images.length;
        return { title: row.title || `Chapter ${idx + 1}`, doc, images: images.map((img) => ({ id: img.id, afterBlockId: img.afterBlockId, bytes: img.bytes, mime: img.mime })) };
      });
      bytes = buildPdf(
        {
          title: book.title || 'Untitled Book',
          author: book.author_name ?? undefined,
          chapters: pdfChapters,
          cover: cover ? { bytes: cover.bytes, mime: cover.mime, layout: cover.layout ?? null } : null,
          pageSize: payload.pageSize ?? '6x9',
          modifiedAt: new Date(now),
        },
        { warnings },
      );
    }
    writeFileSync(target, bytes);
    jc.progress({ stage: 'completed', label: 'Export written', fraction: 1 });
    const result = {
      fileName,
      format,
      sizeBytes: bytes.length,
      chapters: chapters.length,
      images: totalImages,
      hasCover: Boolean(cover),
      warnings,
      folder: `exports/${bookId}`,
      downloadUrl: `/api/books/${bookId}/exports/${encodeURIComponent(fileName)}`,
    };
    return { result, outputJson: result };
  }

  listExports(bookId: string) {
    const db = this.db();
    const book = db.get<any>('SELECT id FROM books WHERE id = ?', [bookId]);
    if (!book) throw new AppError('not_found', 'Book not found');
    const dir = join(this.ctx.library.exportsDir, bookId);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => /\.(epub|pdf)$/i.test(f))
      .map((f) => {
        const st = statSync(join(dir, f));
        return {
          fileName: f,
          format: f.toLowerCase().endsWith('.epub') ? 'epub' : 'pdf',
          sizeBytes: st.size,
          modifiedAt: st.mtimeMs,
          downloadUrl: `/api/books/${bookId}/exports/${encodeURIComponent(f)}`,
        };
      })
      .sort((a, b) => b.modifiedAt - a.modifiedAt);
  }

  getExportFile(bookId: string, fileName: string): { bytes: Uint8Array; mime: string } {
    const db = this.db();
    const book = db.get<any>('SELECT id FROM books WHERE id = ?', [bookId]);
    if (!book) throw new AppError('not_found', 'Book not found');
    if (fileName !== basename(fileName)) throw new AppError('validation_failed', 'Invalid file name');
    const dir = join(this.ctx.library.exportsDir, bookId);
    const full = resolveWithin(dir, fileName);
    if (!existsSync(full) || !/\.(epub|pdf)$/i.test(fileName)) throw new AppError('not_found', 'Export file not found');
    return { bytes: new Uint8Array(readFileSync(full)), mime: fileName.toLowerCase().endsWith('.epub') ? 'application/epub+zip' : 'application/pdf' };
  }
}

export { ImageKind };
