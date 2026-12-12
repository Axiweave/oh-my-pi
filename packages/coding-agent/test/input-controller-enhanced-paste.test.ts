import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { cfgImagesNoAutoResize } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as imageResize from "@oh-my-pi/pi-coding-agent/utils/image-resize";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-input";
import { imageAttachmentSource } from "@oh-my-pi/pi-coding-agent/utils/image-source";
import { Composer } from "../src/ui/composer";
import { initTheme } from "../src/ui/theme/service";
import * as uiHelpers from "../src/modes/utils/ui-helpers";
import { setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { tiffRaster } from "./helpers/tiff-raster";
import { createTestSession } from "./utilities";

const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
	"base64",
);
// A decodable 1x1 red BMP is not a PNG, even when its transfer digest matches.
const BMP = Buffer.from("Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAD/AA==", "base64");
const MANIFEST_MIME = "application/vnd.ghostel.paste-v1+json";
const imageMime = Buffer.from("image/png").toBase64();
const manifestMime = Buffer.from(MANIFEST_MIME).toBase64();
const textMime = Buffer.from("text/plain").toBase64();

function packet(metadata: string, payload?: string): string {
	return `\x1b]5522;${metadata}${payload === undefined ? "" : `;${payload}`}\x1b\\`;
}

function startVerifiedPaste(terminal: ModeTerminal, writes: string[], mimeType = "image/png"): string {
	terminal.feed(packet("type=read:status=OK:pw=cGFzdGU="));
	terminal.feed(packet(`type=read:status=DATA:mime=${manifestMime}`));
	terminal.feed(packet(`type=read:status=DATA:mime=${Buffer.from(mimeType).toBase64()}`));
	terminal.feed(packet("type=read:status=DONE"));
	const request = writes.findLast(data => data.startsWith("\x1b]5522;type=read"));
	const id = request?.match(/:id=([^:;\x07\x1b]+)/)?.[1];
	if (!id) throw new Error("The receiver did not request a verified image.");
	return id;
}

function finishVerifiedPaste(terminal: ModeTerminal, id: string, bytes: Buffer = PNG, mimeType = "image/png"): void {
	const manifest = {
		version: 1,
		mime: mimeType,
		bytes: bytes.length,
		sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
		remaining_ms: 10_000,
	};
	terminal.feed(packet(`type=read:status=OK:id=${id}`));
	terminal.feed(
		packet(`type=read:status=DATA:id=${id}:mime=${manifestMime}`, Buffer.from(JSON.stringify(manifest)).toBase64()),
	);
	terminal.feed(packet(`type=read:status=DATA:id=${id}:mime=${Buffer.from(mimeType).toBase64()}`, bytes.toBase64()));
	terminal.feed(packet(`type=read:status=DONE:id=${id}`));
}

function pasteText(terminal: ModeTerminal, text: string): void {
	terminal.feed(packet("type=read:status=OK:pw=cGFzdGU="));
	terminal.feed(packet(`type=read:status=DATA:mime=${textMime}`));
	terminal.feed(packet("type=read:status=DONE"));
	terminal.feed(packet("type=read:status=OK"));
	terminal.feed(packet(`type=read:status=DATA:mime=${textMime}`, Buffer.from(text).toBase64()));
	terminal.feed(packet("type=read:status=DONE"));
}

type PreparationStage = "validation" | "normalization" | "resize" | "storage" | "links" | "dimensions";

let settingsState: SettingsTestState | undefined;
let tempDir: TempDir;
const cleanups: Array<() => Promise<void>> = [];

beforeAll(() => initTheme());
beforeEach(async () => {
	settingsState = beginSettingsTest();
	tempDir = TempDir.createSync(path.join(os.tmpdir(), "omp-verified-image-"));
	setAgentDir(tempDir.path());
	await Settings.init({ inMemory: true, cwd: tempDir.path() });
	cfgImagesNoAutoResize.set(settings, true);
});
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
	tempDir.removeSync();
});

async function createHarness() {
	const terminal = createModeTerminal();
	await terminal.start();
	const writes = terminal.memory.output;
	const { shell, composer: editor } = terminal.frame;
	editor.setText("draft ");
	const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions"));
	const sessionChanges = new Set<() => void>();
	const state = { transitioning: false };
	const ctx = createInteractiveModeContext({
		shell,
		composer: editor,
		interceptInput: handler => shell.interceptInput(handler),
		addGlobalKeyHandler: handler => shell.addGlobalKeyHandler(handler),
		sessionManager,
		keybindings: KeybindingsManager.inMemory(),
		session: {
			get isSessionTransitioning() {
				return state.transitioning;
			},
			registerSessionChangeCallback: callback => {
				sessionChanges.add(callback);
				return () => sessionChanges.delete(callback);
			},
			prewarmModelConnection: vi.fn(),
		},
	});
	const controller = new InputController(ctx, {
		readImage: async () => null,
		readText: async () => "",
	});
	controller.setupKeyHandlers();
	const removeTerminal = shell.onTerminalState(started => {
		if (started) controller.enableEnhancedPaste();
		else controller.disableEnhancedPaste();
	});
	cleanups.push(async () => {
		removeTerminal();
		controller.disposeEnhancedPaste();
		await shell.stop();
		terminal.dispose();
	});
	return { terminal, writes, shell, editor, sessionManager, sessionChanges, state, ctx, controller };
}

async function expectOriginalImageFiles(
	h: { editor: Composer; sessionManager: SessionManager },
	index: number,
	bytes: Buffer,
): Promise<void> {
	const source = imageAttachmentSource(h.editor.pendingImages[index]!);
	expect(source?.kind).toBe("image");
	const savedPath = source!.path.startsWith("local://")
		? resolveLocalUrlToPath(source!.path, {
				getArtifactsDir: () => h.sessionManager.getArtifactsDir(),
				getSessionId: () => h.sessionManager.getSessionId(),
			})
		: source!.path;
	expect(await Bun.file(savedPath).bytes()).toEqual(new Uint8Array(bytes));
	const link = h.editor.pendingImageLinks[index]!;
	expect(link).toBeDefined();
	expect(h.editor.imageLink(h.editor.chips()[index]!)).toBe(link);
	expect(await Bun.file(link).bytes()).toEqual(new Uint8Array(bytes));
}

/** Hold one real preparation result. The final dimension result marks the last asynchronous step. */
function deferPreparation(stage: PreparationStage) {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const dimensionsFinished = Promise.withResolvers<void>();
	let paused = false;
	let resizing = false;
	async function pause(): Promise<void> {
		if (paused) return;
		paused = true;
		entered.resolve();
		await release.promise;
	}
	const metadata = Bun.Image.prototype.metadata;
	vi.spyOn(Bun.Image.prototype, "metadata").mockImplementation(async function (this: Bun.Image) {
		const result = await metadata.call(this);
		if (!resizing) {
			if (stage === "dimensions") await pause();
			dimensionsFinished.resolve();
		}
		return result;
	});
	if (stage === "validation") {
		const validate = imageLoading.imageDecodeFailureReason;
		vi.spyOn(imageLoading, "imageDecodeFailureReason").mockImplementation(async (image, requireKnownFormat) => {
			const result = await validate(image, requireKnownFormat);
			await pause();
			return result;
		});
	} else if (stage === "normalization") {
		const normalize = imageLoading.ensureSupportedImageInput;
		vi.spyOn(imageLoading, "ensureSupportedImageInput").mockImplementation(async image => {
			const result = await normalize(image);
			await pause();
			return result;
		});
	} else if (stage === "resize") {
		cfgImagesNoAutoResize.set(settings, false);
		const resize = imageResize.resizeImage;
		vi.spyOn(imageResize, "resizeImage").mockImplementation(async (image, options) => {
			resizing = true;
			try {
				const result = await resize(image, options);
				await pause();
				return result;
			} finally {
				resizing = false;
			}
		});
	} else if (stage === "storage") {
		const write = Bun.write as (...args: unknown[]) => Promise<number>;
		vi.spyOn(Bun, "write").mockImplementation(async (...args: unknown[]) => {
			const result = await write(...args);
			const destination = args[0];
			if (typeof destination === "string" && path.basename(destination).startsWith("pasted-image-")) await pause();
			return result;
		});
	} else if (stage === "links") {
		const materialize = uiHelpers.materializeImageChipLinks;
		vi.spyOn(uiHelpers, "materializeImageChipLinks").mockImplementation(async (images, manager) => {
			const result = await materialize(images, manager);
			await pause();
			return result;
		});
	}
	return {
		entered: entered.promise,
		async finish() {
			release.resolve();
			await dimensionsFinished.promise;
			// No native work remains after the final dimension result. Drain its continuations.
			const settled = Promise.withResolvers<void>();
			setImmediate(settled.resolve);
			await settled.promise;
		},
	};
}

function expectUntouched(editor: Composer): void {
	expect(editor.pendingImages).toEqual([]);
	expect(editor.pendingImageLinks).toEqual([]);
	expect(editor.chipRanges()).toEqual([]);
	expect(editor.text()).toBe("draft ");
	expect(editor.expandedText()).toBe("draft ");
	expect(editor.chips()).toEqual([]);
}

function expectNoImageAtom(editor: Composer): void {
	const label = "[Image #1]";
	editor.insertText(label);
	expect(editor.expandedText()).toBe(`draft ${label}`);
}

describe("InputController enhanced-paste editor commit", () => {
	for (const [bytes, mimeType] of [
		...[
			Buffer.alloc(0),
			PNG.subarray(0, 1),
			PNG.subarray(0, 40),
			Buffer.from("not an image"),
			BMP,
			tiffRaster(true),
		].map(bytes => [bytes, "image/png"] as const),
		[PNG, "image/tiff"],
		[tiffRaster(true).subarray(0, -2), "image/tiff"],
	] as const) {
		it(`refuses invalid ${mimeType} data (${bytes.length} bytes) and accepts the next valid image`, async () => {
			const h = await createHarness();
			const outcome = Promise.withResolvers<void>();
			vi.spyOn(h.ctx, "showStatus").mockImplementation(() => outcome.resolve());
			const attach = h.editor.attachImage.bind(h.editor);
			vi.spyOn(h.editor, "attachImage").mockImplementation((image, options) => {
				attach(image, options);
				outcome.resolve();
			});
			finishVerifiedPaste(h.terminal, startVerifiedPaste(h.terminal, h.writes, mimeType), bytes, mimeType);
			await outcome.promise;
			expectUntouched(h.editor);
			expect(h.ctx.showStatus).toHaveBeenCalled();
			expect([...new Bun.Glob("**/pasted-image-*").scanSync(tempDir.path())]).toEqual([]);
			const held = deferPreparation("dimensions");
			finishVerifiedPaste(h.terminal, startVerifiedPaste(h.terminal, h.writes));
			await held.entered;
			await held.finish();
			expect(h.editor.pendingImages.map(image => image.data)).toEqual([PNG.toBase64()]);
			expect(h.editor.chips().map(atom => atom.data)).toMatchObject([{ type: "image", n: 1, dims: { w: 1, h: 1 } }]);
		});
	}

	it("shows the TIFF decoder cause without attaching an unsupported compression stream", async () => {
		const h = await createHarness();
		const bytes = tiffRaster(true);
		// Replace the Compression tag value with an unknown method.
		bytes.writeUInt16LE(0xffff, 10 + 3 * 12 + 8);
		const shown = Promise.withResolvers<string>();
		vi.spyOn(h.ctx, "showStatus").mockImplementation(message => shown.resolve(message));
		finishVerifiedPaste(h.terminal, startVerifiedPaste(h.terminal, h.writes, "image/tiff"), bytes, "image/tiff");
		const status = await shown.promise;
		expect(status).toMatch(/tiff/i);
		expect(status).toMatch(/compression/i);
		expectUntouched(h.editor);
		expect([...new Bun.Glob("**/pasted-image-*").scanSync(tempDir.path())]).toEqual([]);
	});

	for (const stage of ["validation", "normalization", "resize", "storage", "links", "dimensions"] as const) {
		it(`rejects expiry across awaited ${stage} without changing the draft`, async () => {
			const h = await createHarness();
			let now = 1_000;
			vi.spyOn(performance, "now").mockImplementation(() => now);
			const held = deferPreparation(stage);
			const id = startVerifiedPaste(h.terminal, h.writes);
			finishVerifiedPaste(h.terminal, id);
			await held.entered;
			expectUntouched(h.editor);
			// Advance the monotonic clock without firing the receiver timer.
			now = 11_000;
			await held.finish();
			expectUntouched(h.editor);
			expectNoImageAtom(h.editor);
			expect(h.ctx.showStatus).toHaveBeenCalled();
		});
	}

	for (const change of ["editor", "view Session", "Session identity"] as const) {
		it(`rejects a ${change} change before DONE`, async () => {
			const h = await createHarness();
			const id = startVerifiedPaste(h.terminal, h.writes);
			const replacement = new Composer();
			replacement.setText("draft ");
			if (change === "editor") {
				Object.defineProperty(h.ctx, "composer", { value: replacement, configurable: true });
				h.shell.focus(replacement.field);
			} else if (change === "view Session") {
				Object.defineProperty(h.ctx, "viewSession", { value: createInteractiveModeContext().session });
			} else {
				vi.spyOn(h.sessionManager, "getSessionId").mockReturnValue("another-session");
			}
			const held = deferPreparation("dimensions");
			finishVerifiedPaste(h.terminal, id);
			await held.entered;
			await held.finish();
			expectUntouched(h.editor);
			expectUntouched(replacement);
			expect(h.ctx.showStatus).toHaveBeenCalled();
		});
	}

	for (const change of [
		"stop",
		"Session",
		"Session identity",
		"transition",
		"focus",
		"editor",
		"view Session",
	] as const) {
		it(`rejects a ${change} change during dimension preparation`, async () => {
			const h = await createHarness();
			const held = deferPreparation("dimensions");
			finishVerifiedPaste(h.terminal, startVerifiedPaste(h.terminal, h.writes));
			await held.entered;
			expectUntouched(h.editor);
			let replacement: Composer | undefined;
			if (change === "stop") {
				await h.shell.stop();
			} else if (change === "Session") {
				// Even a switch back to the original identity must not revive its canceled work.
				for (const callback of h.sessionChanges) callback();
			} else if (change === "Session identity") {
				vi.spyOn(h.sessionManager, "getSessionId").mockReturnValue("another-session");
			} else if (change === "transition") {
				h.state.transitioning = true;
			} else if (change === "focus") {
				h.shell.focus(new Composer().field);
			} else if (change === "editor") {
				replacement = new Composer();
				replacement.setText("draft ");
				Object.defineProperty(h.ctx, "composer", { value: replacement, configurable: true });
				h.shell.focus(replacement.field);
			} else {
				Object.defineProperty(h.ctx, "viewSession", { value: createInteractiveModeContext().session });
			}
			await held.finish();
			expectUntouched(h.editor);
			if (replacement) expectUntouched(replacement);
			expectNoImageAtom(h.editor);
			expect(h.ctx.showStatus).toHaveBeenCalled();
		});
	}

	it("never inserts into a temporary replacement editor after the original editor regains focus", async () => {
		const h = await createHarness();
		const normalize = imageLoading.ensureSupportedImageInput;
		const normalized = Promise.withResolvers<void>();
		const releaseNormalize = Promise.withResolvers<void>();
		vi.spyOn(imageLoading, "ensureSupportedImageInput").mockImplementation(async image => {
			const result = await normalize(image);
			normalized.resolve();
			await releaseNormalize.promise;
			return result;
		});
		finishVerifiedPaste(h.terminal, startVerifiedPaste(h.terminal, h.writes));
		await normalized.promise;
		const replacement = new Composer();
		replacement.setText("draft ");
		Object.defineProperty(h.ctx, "composer", { value: replacement, configurable: true });
		h.shell.focus(replacement.field);
		const held = deferPreparation("dimensions");
		releaseNormalize.resolve();
		await held.entered;
		Object.defineProperty(h.ctx, "composer", { value: h.editor });
		h.shell.focus(h.editor.field);
		await held.finish();
		expect(h.editor.chips().map(atom => atom.data)).toMatchObject([{ type: "image", n: 1, dims: { w: 1, h: 1 } }]);
		expect(h.editor.pendingImages).toHaveLength(1);
		expectUntouched(replacement);
		expectNoImageAtom(replacement);
	});

	it("commits a complete image once with its file link and matching atom", async () => {
		const h = await createHarness();
		const held = deferPreparation("dimensions");
		const id = startVerifiedPaste(h.terminal, h.writes);
		finishVerifiedPaste(h.terminal, id);
		await held.entered;
		expectUntouched(h.editor);
		await held.finish();
		h.terminal.feed(packet(`type=read:status=DONE:id=${id}`));
		expect(h.editor.pendingImages).toHaveLength(1);
		expect(h.editor.chips().map(atom => atom.data)).toMatchObject([{ type: "image", n: 1, dims: { w: 1, h: 1 } }]);
		expect(await imageLoading.imageDecodeFailureReason(h.editor.pendingImages[0]!, true)).toBeNull();
		await expectOriginalImageFiles(h, 0, PNG);
	});

	for (const littleEndian of [true, false]) {
		it(`handles verified ${littleEndian ? "little" : "big"}-endian TIFF without changing its source bytes`, async () => {
			const bytes = tiffRaster(littleEndian);
			const h = await createHarness();
			const outcome = Promise.withResolvers<void>();
			vi.spyOn(h.ctx, "showStatus").mockImplementation(() => outcome.resolve());
			const attach = h.editor.attachImage.bind(h.editor);
			vi.spyOn(h.editor, "attachImage").mockImplementation((image, options) => {
				attach(image, options);
				outcome.resolve();
			});
			const id = startVerifiedPaste(h.terminal, h.writes, "image/tiff");
			finishVerifiedPaste(h.terminal, id, bytes, "image/tiff");
			await outcome.promise;
			expect(h.ctx.showStatus).not.toHaveBeenCalled();
			expect(h.editor.pendingImages).toHaveLength(1);
			expect(h.editor.chips().map(atom => atom.data)).toMatchObject([{ type: "image", n: 1, dims: { w: 2, h: 1 } }]);
			const image = h.editor.pendingImages[0]!;
			expect(image.mimeType).toBe("image/png");
			expect(Buffer.from(image.data, "base64").subarray(0, 8)).toEqual(PNG.subarray(0, 8));
			expect(await imageLoading.imageDecodeFailureReason(image, true)).toBeNull();
			await expectOriginalImageFiles(h, 0, bytes);
		});
	}

	it("keeps legacy image attachment on the same preparation path", async () => {
		const h = await createHarness();
		const held = deferPreparation("dimensions");
		h.terminal.feed(packet("type=read:status=OK:pw=cGFzdGU="));
		h.terminal.feed(packet(`type=read:status=DATA:mime=${imageMime}`));
		h.terminal.feed(packet("type=read:status=DONE"));
		h.terminal.feed(packet("type=read:status=OK"));
		h.terminal.feed(packet(`type=read:status=DATA:mime=${imageMime}`, PNG.toBase64()));
		h.terminal.feed(packet("type=read:status=DONE"));
		await held.entered;
		expect(h.editor.chips()).toHaveLength(1);
		await held.finish();
		expect(h.editor.pendingImages).toHaveLength(1);
		expect(h.editor.chips().map(atom => atom.data)).toMatchObject([{ type: "image", n: 1, dims: { w: 1, h: 1 } }]);
		await expectOriginalImageFiles(h, 0, PNG);
	});

	it("numbers a later local image before a verified image whose dimensions are pending", async () => {
		const h = await createHarness();
		const localPath = path.join(tempDir.path(), "local.png");
		await Bun.write(localPath, PNG);
		const held = deferPreparation("dimensions");
		finishVerifiedPaste(h.terminal, startVerifiedPaste(h.terminal, h.writes));
		await held.entered;
		expectUntouched(h.editor);
		await h.controller.handleImagePathPaste(localPath);
		expect(h.editor.chips().map(atom => atom.data)).toMatchObject([{ type: "image", n: 1, dims: { w: 1, h: 1 } }]);
		await held.finish();
		expect(h.editor.chips().map(atom => atom.data)).toMatchObject([
			{ type: "image", n: 1, dims: { w: 1, h: 1 } },
			{ type: "image", n: 2, dims: { w: 1, h: 1 } },
		]);
		expect(imageAttachmentSource(h.editor.pendingImages[0]!)).toEqual({ path: localPath, kind: "image" });
		await expectOriginalImageFiles(h, 0, PNG);
		await expectOriginalImageFiles(h, 1, PNG);
		expect(h.editor.pendingImageLinks[0]).toBe(localPath);
		expect(h.editor.chips().map(atom => h.editor.imageLink(atom))).toEqual(h.editor.pendingImageLinks);
	});

	it("does not revive pending work or duplicate the receiver after stop and restart", async () => {
		const h = await createHarness();
		const held = deferPreparation("dimensions");
		finishVerifiedPaste(h.terminal, startVerifiedPaste(h.terminal, h.writes));
		await held.entered;
		await h.shell.stop();
		await h.terminal.start();
		h.controller.setupKeyHandlers();
		await held.finish();
		expectUntouched(h.editor);
		const committed = Promise.withResolvers<void>();
		const attach = h.editor.attachImage.bind(h.editor);
		vi.spyOn(h.editor, "attachImage").mockImplementation((image, options) => {
			attach(image, options);
			committed.resolve();
		});
		finishVerifiedPaste(h.terminal, startVerifiedPaste(h.terminal, h.writes));
		await committed.promise;
		expect(h.editor.chips().map(atom => atom.data)).toMatchObject([{ type: "image", n: 1, dims: { w: 1, h: 1 } }]);
		expect(h.editor.pendingImages).toHaveLength(1);
		expect(h.writes.filter(data => data.startsWith("\x1b]5522;type=read"))).toHaveLength(2);
	});

	it("routes legacy text to the actual focused prompt and keeps editor fallback", async () => {
		const h = await createHarness();
		const prompt = new Composer();
		const dialog = h.shell.overlays.show(() => prompt.node, { focus: () => prompt.field });
		pasteText(h.terminal, "synthetic-key");
		expect(prompt.text()).toBe("synthetic-key");
		expectUntouched(h.editor);
		dialog.close();
		h.shell.focus(h.editor.field);
		pasteText(h.terminal, "body");
		expect(h.editor.expandedText()).toBe("draft body");
		h.shell.focus(h.editor.node);
		pasteText(h.terminal, " fallback");
		expect(h.editor.expandedText()).toBe("draft body fallback");
	});

	it("retains the local bracketed-paste promise through dimension preparation and trailing Enter", async () => {
		const h = await createHarness();
		const localPath = path.join(tempDir.path(), "bracketed.png");
		await Bun.write(localPath, PNG);
		// File loading also probes dimensions. Hold only the final insertion probe.
		const normalize = imageLoading.ensureSupportedImageInput;
		const normalized = Promise.withResolvers<void>();
		const releaseNormalize = Promise.withResolvers<void>();
		vi.spyOn(imageLoading, "ensureSupportedImageInput").mockImplementation(async image => {
			const result = await normalize(image);
			normalized.resolve();
			await releaseNormalize.promise;
			return result;
		});
		const submitted = Promise.withResolvers<string>();
		const submit = vi.fn((text: string) => submitted.resolve(text));
		h.editor.onSubmit = submit;
		h.terminal.feed(`\x1b[200~${localPath}\x1b[201~\r`);
		await normalized.promise;
		const held = deferPreparation("dimensions");
		releaseNormalize.resolve();
		await held.entered;
		expect(submit).not.toHaveBeenCalled();
		expect(h.editor.chips()).toHaveLength(1);
		await held.finish();
		expect(await submitted.promise).toMatch(/^draft <IMG id="1" .*size="1x1".*\/> $/);
		expect(submit).toHaveBeenCalledTimes(1);
	});

	for (const change of ["editor", "view Session"] as const) {
		it(`cancels receipt across a real ${change} switch away and back`, async () => {
			const main = await createTestSession({ settingsOverrides: { "images.noAutoResize": true } });
			const sub = await createTestSession({ settingsOverrides: { "images.noAutoResize": true } });
			const terminal = createModeTerminal();
			const writes = terminal.memory.output;
			const mode = new InteractiveMode(
				main.session,
				"test",
				undefined,
				undefined,
				undefined,
				undefined,
				terminal.frame,
			);
			const registry = AgentRegistry.global();
			const ref = registry.register({
				id: "verified-paste-target",
				displayName: "Paste target",
				kind: "sub",
				session: sub.session,
				status: "idle",
			});
			vi.spyOn(mode, "refreshSlashCommandState").mockResolvedValue();
			try {
				await mode.init({ suppressWelcomeIntro: true });
				const original = mode.composer;
				original.setText("draft ");
				const stale = startVerifiedPaste(terminal, writes);
				if (change === "editor") {
					mode.showEditorAreaDialog(() => new Composer().node).close();
				} else {
					await mode.focusAgentSession(ref.id);
					await mode.unfocusSession();
				}
				const fresh = startVerifiedPaste(terminal, writes);
				expect(fresh).not.toBe(stale);
				finishVerifiedPaste(terminal, stale);
				const held = deferPreparation("dimensions");
				finishVerifiedPaste(terminal, fresh);
				await held.entered;
				expectUntouched(original);
				await held.finish();
				expect(original.pendingImages).toHaveLength(1);
				expect(original.chips()[0]?.data).toMatchObject({ type: "image", n: 1, dims: { w: 1, h: 1 } });
			} finally {
				mode.stop();
				await mode.shell.stop();
				terminal.dispose();
				registry.unregister(ref.id, ref);
				await sub.cleanup();
				await main.cleanup();
			}
		});
	}

	it("disposes the receiver when InteractiveMode stops on a prestarted shell", async () => {
		const testSession = await createTestSession({ settingsOverrides: { "images.noAutoResize": true } });
		const terminal = createModeTerminal();
		const writes = terminal.memory.output;
		await terminal.start();
		const mode = new InteractiveMode(
			testSession.session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			terminal.frame,
		);
		vi.spyOn(mode, "refreshSlashCommandState").mockResolvedValue();
		try {
			await mode.init({ suppressWelcomeIntro: true });
			mode.composer.setText("draft ");
			const held = deferPreparation("dimensions");
			finishVerifiedPaste(terminal, startVerifiedPaste(terminal, writes));
			await held.entered;
			mode.stop();
			await held.finish();
			expectUntouched(mode.composer);
			const readCount = writes.filter(data => data.startsWith("\x1b]5522;type=read")).length;
			const listing = packet("type=read:status=OK:pw=cGFzdGU=");
			mode.shell.input({ type: "osc", raw: listing });
			expect(writes.filter(data => data.startsWith("\x1b]5522;type=read"))).toHaveLength(readCount);
			const disableCount = writes.filter(data => data === "\x1b[?5522l").length;
			await mode.shell.stop();
			expect(writes.filter(data => data === "\x1b[?5522l")).toHaveLength(disableCount);
			const enableCount = writes.filter(data => data === "\x1b[?5522h").length;
			await terminal.start();
			expect(writes.filter(data => data === "\x1b[?5522h")).toHaveLength(enableCount);
		} finally {
			mode.stop();
			await mode.shell.stop();
			terminal.dispose();
			await testSession.cleanup();
		}
	});
});
