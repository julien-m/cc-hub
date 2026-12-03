import { describe, expect, it, spyOn } from "bun:test";
import * as env from "../../src/services/env.ts";
import { downloadFile, generateMedia } from "../../src/services/poyo-media.ts";

describe("Poyo media error reporting", () => {
	const privateUrl = "https://storage.example.test/image.png?token=private";
	const privateError = { message: privateUrl, type: "invalid_request_error" };

	it.each([
		{ status: 400, body: { code: 400, error: privateError }, reason: "HTTP 400" },
		{ status: 200, body: { code: 400, error: privateError }, reason: "API code 400" },
		{ status: 200, body: { code: 400, data: { error: privateError } }, reason: "API code 400" },
	])("reports a submit rejection as $reason without exposing the response", async ({ status, body, reason }) => {
		const key = spyOn(env, "getEnv").mockReturnValue("test-key");
		const fetchMock = spyOn(globalThis, "fetch").mockResolvedValue(Response.json(body, { status }));
		try {
			await expect(generateMedia({ model: "test-model", input: {} })).rejects.toEqual(
				new Error(`Poyo submit error (${reason})`),
			);
			expect(fetchMock).toHaveBeenCalledTimes(1);
		} finally {
			fetchMock.mockRestore();
			key.mockRestore();
		}
	});

	it("reports download failure without exposing the result URL", async () => {
		const fetchMock = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 403 }));
		try {
			await expect(downloadFile(privateUrl, "unused.png")).rejects.toEqual(
				new Error("Poyo download failed (HTTP 403)"),
			);
		} finally {
			fetchMock.mockRestore();
		}
	});
});
