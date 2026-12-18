import { Logger } from '@nestjs/common';
import { execFile } from 'child_process';
import { createReadStream, existsSync } from 'fs';
import { rename, stat, unlink } from 'fs/promises';
import { extname } from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
const logger = new Logger('PdfCompression');

export type PdfCompressionPreset = 'screen' | 'ebook' | 'printer' | 'prepress' | 'default';

export const DEFAULT_PDF_COMPRESS_THRESHOLD_BYTES = 5 * 1024 * 1024; // 5 MB
export const DEFAULT_PDF_COMPRESS_PRESET: PdfCompressionPreset = 'ebook'; // 150 DPI
export const DEFAULT_PDF_COMPRESS_TIMEOUT_MS = 120_000; // 2 minutes

const VALID_PRESETS = new Set<PdfCompressionPreset>([
    'screen',
    'ebook',
    'printer',
    'prepress',
    'default',
]);

export type PdfCompressionSkippedReason =
    | 'disabled'
    | 'not-pdf'
    | 'missing-file'
    | 'below-threshold'
    | 'digitally-signed'
    | 'gs-unavailable'
    | 'gs-failed'
    | 'no-size-reduction';

export interface PdfCompressionResult {
    compressed: boolean;
    originalSize: number;
    finalSize: number;
    savedBytes: number;
    skippedReason?: PdfCompressionSkippedReason;
}

export type GhostscriptExecRunner = (
    binary: string,
    args: string[],
    timeoutMs: number,
) => Promise<void>;

export interface CompressPdfOptions {
    enabled?: boolean;
    thresholdBytes?: number;
    preset?: PdfCompressionPreset;
    skipSigned?: boolean;
    timeoutMs?: number;
    gsBinary?: string;
    execRunner?: GhostscriptExecRunner;
}

const defaultExecRunner: GhostscriptExecRunner = async (binary, args, timeoutMs) => {
    await execFileAsync(binary, args, {
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
    });
};

function parseBooleanEnv(value: string | undefined, defaultValue: boolean): boolean {
    if (value === undefined || value === '') return defaultValue;
    const normalized = value.trim().toLowerCase();
    if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
    return defaultValue;
}

function resolveThresholdBytes(explicit?: number): number {
    if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 0) {
        return explicit;
    }
    const rawMb = process.env.PDF_COMPRESS_THRESHOLD_MB;
    if (rawMb !== undefined && rawMb !== '') {
        const parsedMb = Number(rawMb);
        if (Number.isFinite(parsedMb) && parsedMb >= 0) {
            return Math.round(parsedMb * 1024 * 1024);
        }
    }
    return DEFAULT_PDF_COMPRESS_THRESHOLD_BYTES;
}

function resolvePreset(explicit?: PdfCompressionPreset): PdfCompressionPreset {
    if (explicit && VALID_PRESETS.has(explicit)) {
        return explicit;
    }
    const envPreset = process.env.PDF_COMPRESS_PRESET?.trim().toLowerCase() as
        | PdfCompressionPreset
        | undefined;
    if (envPreset && VALID_PRESETS.has(envPreset)) {
        return envPreset;
    }
    return DEFAULT_PDF_COMPRESS_PRESET;
}

function resolveTimeoutMs(explicit?: number): number {
    if (explicit !== undefined && Number.isFinite(explicit) && explicit > 0) {
        return explicit;
    }
    const raw = process.env.PDF_COMPRESS_TIMEOUT_MS;
    if (raw !== undefined && raw !== '') {
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed > 0) {
            return parsed;
        }
    }
    return DEFAULT_PDF_COMPRESS_TIMEOUT_MS;
}

function resolveGsCandidates(explicit?: string): string[] {
    if (explicit) return [explicit];
    const envBinary = process.env.GS_BINARY?.trim();
    if (envBinary) return [envBinary];
    return process.platform === 'win32' ? ['gswin64c', 'gswin32c', 'gs'] : ['gs'];
}

export function isPdfUpload(file?: Pick<Express.Multer.File, 'mimetype' | 'originalname' | 'path'> | null): boolean {
    if (!file) return false;
    const mime = (file.mimetype || '').toLowerCase();
    const ext = extname(file.originalname || file.path || '').toLowerCase();
    return mime === 'application/pdf' || ext === '.pdf';
}

/**
 * Streams a PDF in chunks to detect embedded PKI digital signature markers
 * without loading large files completely into memory.
 */
export async function hasPdfDigitalSignature(filePath: string): Promise<boolean> {
    const CHUNK_OVERLAP = 128;
    const TYPE_SIG_REGEX = /\/Type\s*\/Sig\b/;
    const BYTE_RANGE_REGEX = /\/ByteRange\s*\[/;
    const SUBFILTER_SIG_REGEX = /\/SubFilter\s*\/(?:adbe\.pkcs7|ETSI\.CAdES|adbe\.x509)/;

    let tail = '';
    let hasTypeSig = false;
    let hasByteRange = false;

    return new Promise((resolve, reject) => {
        const stream = createReadStream(filePath, { highWaterMark: 1024 * 1024 });

        stream.on('data', (chunk: Buffer | string) => {
            const chunkStr = typeof chunk === 'string' ? chunk : chunk.toString('latin1');
            const windowStr = tail + chunkStr;

            if (SUBFILTER_SIG_REGEX.test(windowStr)) {
                stream.destroy();
                resolve(true);
                return;
            }

            if (TYPE_SIG_REGEX.test(windowStr)) {
                hasTypeSig = true;
            }
            if (BYTE_RANGE_REGEX.test(windowStr)) {
                hasByteRange = true;
            }
            if (hasTypeSig && hasByteRange) {
                stream.destroy();
                resolve(true);
                return;
            }

            tail = windowStr.slice(-CHUNK_OVERLAP);
        });

        stream.on('end', () => resolve(false));
        stream.on('close', () => resolve(false));
        stream.on('error', (err) => reject(err));
    });
}

function isEnoentError(err: unknown): boolean {
    return (
        typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        (err as { code?: string }).code === 'ENOENT'
    );
}

function formatMb(bytes: number): string {
    return (bytes / (1024 * 1024)).toFixed(2);
}

/**
 * Compresses an uploaded PDF file in place using Ghostscript when it exceeds the configured threshold.
 * Preserves digital signatures, keeps the original file on failure or when compression does not reduce size,
 * and updates `file.size` to the resulting byte length.
 */
export async function compressUploadedPdfIfNeeded(
    file: Express.Multer.File | undefined | null,
    options: CompressPdfOptions = {},
): Promise<PdfCompressionResult> {
    const initialSize = file?.size ?? 0;

    if (!file || !file.path || !existsSync(file.path)) {
        return {
            compressed: false,
            originalSize: initialSize,
            finalSize: initialSize,
            savedBytes: 0,
            skippedReason: 'missing-file',
        };
    }

    const enabled = options.enabled ?? parseBooleanEnv(process.env.PDF_COMPRESS_ENABLED, true);
    if (!enabled) {
        return {
            compressed: false,
            originalSize: initialSize,
            finalSize: initialSize,
            savedBytes: 0,
            skippedReason: 'disabled',
        };
    }

    if (!isPdfUpload(file)) {
        return {
            compressed: false,
            originalSize: initialSize,
            finalSize: initialSize,
            savedBytes: 0,
            skippedReason: 'not-pdf',
        };
    }

    const fileStat = await stat(file.path);
    const originalSize = fileStat.size;
    file.size = originalSize;

    const thresholdBytes = resolveThresholdBytes(options.thresholdBytes);
    if (originalSize < thresholdBytes) {
        return {
            compressed: false,
            originalSize,
            finalSize: originalSize,
            savedBytes: 0,
            skippedReason: 'below-threshold',
        };
    }

    const skipSigned = options.skipSigned ?? parseBooleanEnv(process.env.PDF_COMPRESS_SKIP_SIGNED, true);
    if (skipSigned) {
        try {
            if (await hasPdfDigitalSignature(file.path)) {
                logger.log(
                    `Skipped compression for digitally signed PDF "${file.originalname || file.path}" (${formatMb(originalSize)} MB)`,
                );
                return {
                    compressed: false,
                    originalSize,
                    finalSize: originalSize,
                    savedBytes: 0,
                    skippedReason: 'digitally-signed',
                };
            }
        } catch (err) {
            logger.warn(
                `Failed to inspect PDF digital signature for "${file.originalname || file.path}": ${(err as Error).message}`,
            );
        }
    }

    const preset = resolvePreset(options.preset);
    const timeoutMs = resolveTimeoutMs(options.timeoutMs);
    const candidates = resolveGsCandidates(options.gsBinary);
    const execRunner = options.execRunner ?? defaultExecRunner;
    const tempOutputPath = `${file.path}.${process.pid}.${Date.now()}.gs.tmp.pdf`;

    const buildArgs = (outputPath: string, inputPath: string) => [
        '-sDEVICE=pdfwrite',
        '-dCompatibilityLevel=1.5',
        `-dPDFSETTINGS=/${preset}`,
        '-dNOPAUSE',
        '-dQUIET',
        '-dBATCH',
        '-dSAFER',
        '-dAutoRotatePages=/None',
        `-sOutputFile=${outputPath}`,
        inputPath,
    ];

    try {
        let executed = false;
        let lastError: unknown;

        for (const binary of candidates) {
            try {
                await execRunner(binary, buildArgs(tempOutputPath, file.path), timeoutMs);
                executed = true;
                break;
            } catch (err) {
                lastError = err;
                if (isEnoentError(err)) {
                    continue;
                }
                break;
            }
        }

        if (!executed) {
            if (isEnoentError(lastError)) {
                logger.warn(
                    `Ghostscript binary not found (${candidates.join(', ')}); keeping original PDF "${file.originalname || file.path}"`,
                );
                return {
                    compressed: false,
                    originalSize,
                    finalSize: originalSize,
                    savedBytes: 0,
                    skippedReason: 'gs-unavailable',
                };
            }

            logger.warn(
                `Ghostscript compression failed for "${file.originalname || file.path}": ${(lastError as Error)?.message ?? lastError}`,
            );
            return {
                compressed: false,
                originalSize,
                finalSize: originalSize,
                savedBytes: 0,
                skippedReason: 'gs-failed',
            };
        }

        if (!existsSync(tempOutputPath)) {
            logger.warn(`Ghostscript did not produce output file for "${file.originalname || file.path}"`);
            return {
                compressed: false,
                originalSize,
                finalSize: originalSize,
                savedBytes: 0,
                skippedReason: 'gs-failed',
            };
        }

        const compressedStat = await stat(tempOutputPath);
        const compressedSize = compressedStat.size;

        if (compressedSize <= 0 || compressedSize >= originalSize) {
            logger.log(
                `Compressed PDF was not smaller (${formatMb(originalSize)} MB -> ${formatMb(compressedSize)} MB); keeping original "${file.originalname || file.path}"`,
            );
            return {
                compressed: false,
                originalSize,
                finalSize: originalSize,
                savedBytes: 0,
                skippedReason: 'no-size-reduction',
            };
        }

        await rename(tempOutputPath, file.path);
        file.size = compressedSize;
        const savedBytes = originalSize - compressedSize;
        const reductionPct = ((savedBytes / originalSize) * 100).toFixed(1);

        logger.log(
            `Compressed PDF "${file.originalname || file.path}" [${preset}]: ${formatMb(originalSize)} MB -> ${formatMb(compressedSize)} MB (-${reductionPct}%)`,
        );

        return {
            compressed: true,
            originalSize,
            finalSize: compressedSize,
            savedBytes,
        };
    } finally {
        if (existsSync(tempOutputPath)) {
            await unlink(tempOutputPath).catch(() => undefined);
        }
    }
}
