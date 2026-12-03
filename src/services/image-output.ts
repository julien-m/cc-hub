import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { promisify } from "node:util";
import { resolveOutputPath } from "./artifacts.ts";
import { downloadFile } from "./poyo-media.ts";

const execFileAsync = promisify(execFile);

/**
 * Download the generated image and honor an explicit PNG output name.
 * @param url - The provider's result URL.
 * @param output - The requested output path or artifact name.
 * @returns The path to the completed image.
 */
export const saveGeneratedImage = async (url: string, output: string): Promise<string> => {
	const requestedPng = extname(output).toLowerCase() === ".png";
	const destPath = resolveOutputPath(url, output, "png", { preserveName: requestedPng });
	await mkdir(dirname(destPath), { recursive: true });

	if (!requestedPng) return downloadFile(url, destPath);

	// Stage beside the destination so a failed decode leaves any previous output intact.
	const staging = await mkdtemp(join(dirname(destPath), ".cc-hub-image-"));
	try {
		const source = join(staging, "source");
		const converted = join(staging, "converted.png");
		await downloadFile(url, source);
		try {
			// macOS sips reads the downloaded format and encodes PNG independently of the provider URL.
			await execFileAsync("/usr/bin/sips", ["-s", "format", "png", source, "--out", converted], { timeout: 30_000 });
		} catch {
			throw new Error("Could not convert the PoYo image to PNG");
		}
		await rename(converted, destPath);
		return destPath;
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
};
