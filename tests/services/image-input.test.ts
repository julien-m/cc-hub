import { describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as env from "../../src/services/env.ts";
import { resolveImageInput, validateImageExtension } from "../../src/services/image-input.ts";

describe("validateImageExtension", () => {
	it("should accept .png", () => {
		expect(validateImageExtension("photo.png")).toBe("image/png");
	});

	it("should accept .jpg", () => {
		expect(validateImageExtension("photo.jpg")).toBe("image/jpeg");
	});

	it("should accept .jpeg", () => {
		expect(validateImageExtension("photo.jpeg")).toBe("image/jpeg");
	});

	it("should accept .webp", () => {
		expect(validateImageExtension("photo.webp")).toBe("image/webp");
	});

	it("should be case-insensitive", () => {
		expect(validateImageExtension("photo.PNG")).toBe("image/png");
	});

	it("should throw for unsupported extension", () => {
		expect(() => validateImageExtension("doc.pdf")).toThrow("Unsupported image format");
	});

	it("should throw for file with no extension", () => {
		expect(() => validateImageExtension("noext")).toThrow("Unsupported image format");
	});
});

describe("resolveImageInput", () => {
	it("should pass HTTP URLs through directly", async () => {
		const result = await resolveImageInput("http://example.com/photo.png");
		expect(result).toEqual(["http://example.com/photo.png"]);
	});

	it("should pass HTTPS URLs through directly", async () => {
		const result = await resolveImageInput("https://cdn.example.com/img.jpg");
		expect(result).toEqual(["https://cdn.example.com/img.jpg"]);
	});

	it("should pass URLs through without validating extension", async () => {
		const result = await resolveImageInput("https://example.com/api/image?id=42");
		expect(result).toEqual(["https://example.com/api/image?id=42"]);
	});

	it("should throw for non-existent local file", async () => {
		await expect(resolveImageInput("/tmp/nonexistent-image-abc123.png")).rejects.toThrow("Image not found");
	});

	const png = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
		"base64",
	);
	const hostedUrl = "https://storage.example.test/temp/reference.png";
	const expectedEndpoint = "https://api.poyo.ai/api/common/upload/stream";

	it.each([
		{ name: "hosted URL", status: 200, body: { code: 200, data: { file_url: hostedUrl } }, error: null },
		{ name: "HTTP rejection", status: 429, body: { detail: "private payload" }, error: "HTTP 429" },
		{ name: "API rejection", status: 200, body: { code: 400, error: "private payload" }, error: "API code 400" },
		{
			name: "invalid URL",
			status: 200,
			body: { code: 200, data: { file_url: "data:image/png;base64,private-payload" } },
			error: "missing usable file URL",
		},
	])("handles a local PNG upload with $name", async ({ status, body, error }) => {
		const directory = mkdtempSync(join(tmpdir(), "cc-hub-image-"));
		const pngPath = join(directory, "reference.PNG");
		writeFileSync(pngPath, png);
		const key = spyOn(env, "getEnv").mockReturnValue("test-key");
		const fetchMock = spyOn(globalThis, "fetch").mockResolvedValue(Response.json(body, { status }));
		try {
			// Capture the outcome so the wire-contract assertions also run on rejection.
			const result = await resolveImageInput(pngPath).catch((failure: Error) => failure);
			const [endpoint, request] = fetchMock.mock.calls[0];
			expect(endpoint).toBe(expectedEndpoint);
			expect(request?.method).toBe("POST");
			const multipart = await new Response(request?.body).formData();
			const part = multipart.get("file") as File;
			expect(part.name).toBe("reference.PNG");
			expect(part.type).toBe("image/png");
			expect(Buffer.from(await part.arrayBuffer())).toEqual(png);
			if (error) {
				expect(result).toBeInstanceOf(Error);
				const message = (result as Error).message;
				expect(message).toContain(error);
				expect(message).toContain("reference.PNG");
				expect(message).not.toContain("private");
			} else {
				expect(result).toEqual([hostedUrl]);
			}
		} finally {
			fetchMock.mockRestore();
			key.mockRestore();
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
