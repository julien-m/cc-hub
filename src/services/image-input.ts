import { existsSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { ConfigError } from "../errors.ts";
import { getEnv } from "./env.ts";

/** Maps supported image extensions to MIME types. */
const IMAGE_MIME_TYPES = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
} as const satisfies Record<string, string>;

/** Maps supported video extensions to MIME types. */
const VIDEO_MIME_TYPES = {
	".mp4": "video/mp4",
	".webm": "video/webm",
	".mov": "video/quicktime",
} as const satisfies Record<string, string>;

/**
 * Validates that a file path has a supported image extension.
 * @param filePath - The file path to validate
 * @returns The MIME type for the extension
 * @throws If the extension is not supported
 */
export const validateImageExtension = (filePath: string): string => {
	const ext = extname(filePath).toLowerCase();
	const mime = (IMAGE_MIME_TYPES as Record<string, string>)[ext];
	if (!mime) {
		const supported = Object.keys(IMAGE_MIME_TYPES)
			.map((e) => e.slice(1))
			.join(", ");
		throw new Error(`Unsupported image format: ${ext ? ext.slice(1) : "(none)"}. Supported: ${supported}`);
	}
	return mime;
};

/**
 * Validates that a file path has a supported video extension.
 * @param filePath - The file path to validate
 * @returns The MIME type for the extension
 * @throws If the extension is not supported
 */
export const validateVideoExtension = (filePath: string): string => {
	const ext = extname(filePath).toLowerCase();
	const mime = (VIDEO_MIME_TYPES as Record<string, string>)[ext];
	if (!mime) {
		const supported = Object.keys(VIDEO_MIME_TYPES)
			.map((e) => e.slice(1))
			.join(", ");
		throw new Error(`Unsupported video format: ${ext ? ext.slice(1) : "(none)"}. Supported: ${supported}`);
	}
	return mime;
};

/**
 * Resolves a local file path or URL into an image_urls array for the Poyo API.
 *
 * - URLs (http/https) are returned as-is.
 * - Local files are uploaded to Poyo temporary storage.
 *
 * @param pathOrUrl - A local file path or HTTP(S) URL
 * @returns An array of image URLs for the Poyo API
 * @throws If the local file is missing, unsupported, or cannot be uploaded
 */
export const resolveImageInput = async (pathOrUrl: string): Promise<string[]> => {
	if (pathOrUrl.startsWith("http://") || pathOrUrl.startsWith("https://")) {
		return [pathOrUrl];
	}

	const absPath = resolve(pathOrUrl);
	if (!existsSync(absPath)) {
		throw new Error(`Image not found: ${absPath}`);
	}

	return [await uploadToPoyo(absPath, validateImageExtension(absPath))];
};

/**
 * Resolves a local file path or URL into a video URL for the Poyo API.
 *
 * - URLs (http/https) are returned as-is.
 * - Local files are uploaded to Poyo temporary storage.
 *
 * @param pathOrUrl - A local file path or HTTP(S) URL
 * @returns A video URL for the Poyo API
 * @throws If the local file is missing, unsupported, or cannot be uploaded
 */
export const resolveVideoInput = async (pathOrUrl: string): Promise<string> => {
	if (pathOrUrl.startsWith("http://") || pathOrUrl.startsWith("https://")) {
		return pathOrUrl;
	}

	const absPath = resolve(pathOrUrl);
	if (!existsSync(absPath)) {
		throw new Error(`Video not found: ${absPath}`);
	}

	return uploadToPoyo(absPath, validateVideoExtension(absPath));
};

// @spec FR-005: Stop when media upload fails — .specs/features/001-multi-reference-files/spec.md#fr-005
const uploadToPoyo = async (path: string, mime: string): Promise<string> => {
	const apiKey = getEnv("POYO_API_KEY");
	if (!apiKey) throw new ConfigError("POYO_API_KEY not configured in .env");

	const body = new FormData();
	body.set("file", Bun.file(path, { type: mime }), basename(path));
	const label = `Poyo upload failed for ${basename(path)}`;
	let res: Response;
	try {
		res = await fetch("https://api.poyo.ai/api/common/upload/stream", {
			method: "POST",
			headers: { Authorization: `Bearer ${apiKey}` },
			body,
			signal: AbortSignal.timeout(30_000),
		});
	} catch {
		throw new Error(`${label} (request failed or timed out)`);
	}

	if (!res.ok) throw new Error(`${label} (HTTP ${res.status})`);
	const json = (await res.json().catch(() => null)) as { code?: unknown; data?: { file_url?: unknown } } | null;
	if (json?.code !== 200) {
		const reason = Number.isInteger(json?.code) ? `API code ${json?.code}` : "invalid API response";
		throw new Error(`${label} (${reason})`);
	}

	// Generation endpoints fetch a hosted URL, so never fall back to inline file data.
	const fileUrl = json.data?.file_url;
	if (typeof fileUrl !== "string" || !/^https?:\/\//i.test(fileUrl) || !URL.canParse(fileUrl)) {
		throw new Error(`${label} (missing usable file URL)`);
	}
	return fileUrl;
};
