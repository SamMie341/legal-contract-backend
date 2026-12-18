import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    compressUploadedPdfIfNeeded,
    hasPdfDigitalSignature,
} from '../src/core/utils/pdf-compression.util.js';

describe('pdf-compression.util', () => {
    const tempDirs: string[] = [];
    const envBackup: Record<string, string | undefined> = {};

    const createTempDir = () => {
        const dir = mkdtempSync(join(tmpdir(), 'lcm-pdf-compress-'));
        tempDirs.push(dir);
        return dir;
    };

    const setEnv = (key: string, value: string | undefined) => {
        if (!(key in envBackup)) {
            envBackup[key] = process.env[key];
        }
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    };

    const makeMockMulterFile = (filePath: string, overrides: Partial<Express.Multer.File> = {}): Express.Multer.File => ({
        fieldname: 'file',
        originalname: 'contract.pdf',
        encoding: '7bit',
        mimetype: 'application/pdf',
        size: existsSync(filePath) ? readFileSync(filePath).length : 0,
        destination: '',
        filename: 'contract.pdf',
        path: filePath,
        buffer: Buffer.alloc(0),
        stream: undefined as any,
        ...overrides,
    });

    afterEach(() => {
        for (const [key, val] of Object.entries(envBackup)) {
            if (val === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = val;
            }
            delete envBackup[key];
        }
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop();
            if (dir && existsSync(dir)) {
                rmSync(dir, { recursive: true, force: true });
            }
        }
    });

    it('returns missing-file when file or path does not exist', async () => {
        const res = await compressUploadedPdfIfNeeded(undefined);
        expect(res.compressed).toBe(false);
        expect(res.skippedReason).toBe('missing-file');

        const missing = await compressUploadedPdfIfNeeded(makeMockMulterFile('/nonexistent/file.pdf'));
        expect(missing.compressed).toBe(false);
        expect(missing.skippedReason).toBe('missing-file');
    });

    it('skips when disabled via env or non-PDF upload', async () => {
        const dir = createTempDir();
        const pdfPath = join(dir, 'sample.pdf');
        writeFileSync(pdfPath, Buffer.alloc(1024, 'A'));

        setEnv('PDF_COMPRESS_ENABLED', 'false');
        const disabledRes = await compressUploadedPdfIfNeeded(makeMockMulterFile(pdfPath));
        expect(disabledRes.compressed).toBe(false);
        expect(disabledRes.skippedReason).toBe('disabled');

        setEnv('PDF_COMPRESS_ENABLED', 'true');
        const zipPath = join(dir, 'bundle.zip');
        writeFileSync(zipPath, Buffer.alloc(1024, 'Z'));
        const zipRes = await compressUploadedPdfIfNeeded(
            makeMockMulterFile(zipPath, {
                originalname: 'bundle.zip',
                mimetype: 'application/zip',
            }),
        );
        expect(zipRes.compressed).toBe(false);
        expect(zipRes.skippedReason).toBe('not-pdf');
    });

    it('skips PDFs smaller than thresholdBytes', async () => {
        const dir = createTempDir();
        const pdfPath = join(dir, 'small.pdf');
        writeFileSync(pdfPath, Buffer.alloc(500, 'A'));

        const execRunner = vi.fn();
        const res = await compressUploadedPdfIfNeeded(makeMockMulterFile(pdfPath), {
            thresholdBytes: 1024,
            execRunner,
        });

        expect(res.compressed).toBe(false);
        expect(res.skippedReason).toBe('below-threshold');
        expect(execRunner).not.toHaveBeenCalled();
    });

    it('detects PKI digital signatures and skips compression by default', async () => {
        const dir = createTempDir();
        const signedPath = join(dir, 'signed.pdf');
        const payload = `%PDF-1.5\n1 0 obj\n<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /ByteRange [0 100 200 300] >>\nendobj\n${'X'.repeat(2048)}`;
        writeFileSync(signedPath, payload, 'latin1');

        expect(await hasPdfDigitalSignature(signedPath)).toBe(true);

        const execRunner = vi.fn();
        const res = await compressUploadedPdfIfNeeded(makeMockMulterFile(signedPath), {
            thresholdBytes: 100,
            execRunner,
        });

        expect(res.compressed).toBe(false);
        expect(res.skippedReason).toBe('digitally-signed');
        expect(execRunner).not.toHaveBeenCalled();
    });

    it('compresses PDF with Ghostscript args, replaces original file, updates file.size, and removes temp output', async () => {
        const dir = createTempDir();
        const pdfPath = join(dir, 'large.pdf');
        const originalContent = Buffer.concat([Buffer.from('%PDF-1.5\n'), Buffer.alloc(4096, 'A')]);
        const compressedContent = Buffer.concat([Buffer.from('%PDF-1.5\n'), Buffer.alloc(512, 'B')]);
        writeFileSync(pdfPath, originalContent);

        const file = makeMockMulterFile(pdfPath);
        let capturedTempOutput = '';

        const execRunner = vi.fn(async (_binary: string, args: string[]) => {
            const outputArg = args.find((a) => a.startsWith('-sOutputFile='));
            expect(outputArg).toBeDefined();
            capturedTempOutput = outputArg!.slice('-sOutputFile='.length);
            expect(args).toContain('-sDEVICE=pdfwrite');
            expect(args).toContain('-dSAFER');
            expect(args).toContain('-dPDFSETTINGS=/ebook');
            writeFileSync(capturedTempOutput, compressedContent);
        });

        const res = await compressUploadedPdfIfNeeded(file, {
            thresholdBytes: 1024,
            execRunner,
        });

        expect(execRunner).toHaveBeenCalledTimes(1);
        expect(res.compressed).toBe(true);
        expect(res.originalSize).toBe(originalContent.length);
        expect(res.finalSize).toBe(compressedContent.length);
        expect(res.savedBytes).toBe(originalContent.length - compressedContent.length);
        expect(file.size).toBe(compressedContent.length);
        expect(readFileSync(pdfPath)).toEqual(compressedContent);
        expect(existsSync(capturedTempOutput)).toBe(false);
    });

    it('keeps original file and deletes temp file when Ghostscript output is not smaller', async () => {
        const dir = createTempDir();
        const pdfPath = join(dir, 'already-compact.pdf');
        const originalContent = Buffer.alloc(1024, 'A');
        writeFileSync(pdfPath, originalContent);

        const file = makeMockMulterFile(pdfPath);
        let capturedTempOutput = '';

        const execRunner = vi.fn(async (_binary: string, args: string[]) => {
            capturedTempOutput = args.find((a) => a.startsWith('-sOutputFile='))!.slice('-sOutputFile='.length);
            writeFileSync(capturedTempOutput, Buffer.alloc(1200, 'B'));
        });

        const res = await compressUploadedPdfIfNeeded(file, {
            thresholdBytes: 512,
            execRunner,
        });

        expect(res.compressed).toBe(false);
        expect(res.skippedReason).toBe('no-size-reduction');
        expect(file.size).toBe(originalContent.length);
        expect(readFileSync(pdfPath)).toEqual(originalContent);
        expect(existsSync(capturedTempOutput)).toBe(false);
    });

    it('gracefully falls back when Ghostscript binary is unavailable or fails', async () => {
        const dir = createTempDir();
        const pdfPath = join(dir, 'fallback.pdf');
        const originalContent = Buffer.alloc(2048, 'A');
        writeFileSync(pdfPath, originalContent);

        const enoentRunner = vi.fn(async () => {
            const err = new Error('spawn gs ENOENT') as NodeJS.ErrnoException;
            err.code = 'ENOENT';
            throw err;
        });

        const missingGsRes = await compressUploadedPdfIfNeeded(makeMockMulterFile(pdfPath), {
            thresholdBytes: 512,
            execRunner: enoentRunner,
        });
        expect(missingGsRes.compressed).toBe(false);
        expect(missingGsRes.skippedReason).toBe('gs-unavailable');
        expect(readFileSync(pdfPath)).toEqual(originalContent);

        const failRunner = vi.fn(async (_binary: string, args: string[]) => {
            const out = args.find((a) => a.startsWith('-sOutputFile='))!.slice('-sOutputFile='.length);
            writeFileSync(out, Buffer.from('corrupt'));
            throw new Error('Ghostscript exited with code 1');
        });

        const failedRes = await compressUploadedPdfIfNeeded(makeMockMulterFile(pdfPath), {
            thresholdBytes: 512,
            execRunner: failRunner,
        });
        expect(failedRes.compressed).toBe(false);
        expect(failedRes.skippedReason).toBe('gs-failed');
        expect(readFileSync(pdfPath)).toEqual(originalContent);
    });
});
