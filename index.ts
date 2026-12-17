import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRepeat, matchesKey } from "@earendil-works/pi-tui";

const STATUS = "voice-dictation";
const MAX_RECORDING_MS = 120_000;

function findExecutable(command: string): string | undefined {
	const candidates = isAbsolute(command)
		? [command]
		: (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).map((dir) => join(dir, command));
	return candidates.find((candidate) => {
		try {
			accessSync(candidate, constants.X_OK);
			return statSync(candidate).isFile();
		} catch {
			return false;
		}
	});
}

function errorText(value: string) {
	return value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim().slice(-400);
}

interface Recording {
	recorder: ChildProcess;
	abort: AbortController;
	phase: "recording" | "transcribing";
	timer?: ReturnType<typeof setTimeout>;
	killTimer?: ReturnType<typeof setTimeout>;
	done?: Promise<void>;
}

export default function voiceDictation(pi: ExtensionAPI) {
	let active: Recording | undefined;
	let shuttingDown = false;
	const useSpace = process.env.PI_DICTATION_SPACE !== "0";

	function stopRecorder(recording: Recording) {
		clearTimeout(recording.timer);
		if (recording.recorder.kill("SIGINT")) {
			recording.killTimer ??= setTimeout(() => recording.recorder.kill("SIGKILL"), 2_000);
		}
	}

	function transcribe(recording: Recording, ctx: ExtensionContext) {
		if (recording.phase !== "recording" || recording.abort.signal.aborted) return;
		recording.phase = "transcribing";
		ctx.ui.setStatus(STATUS, "Voice: transcribing locally…");
		stopRecorder(recording);
	}

	function cancel(recording: Recording) {
		recording.abort.abort();
		stopRecorder(recording);
	}

	function start(ctx: ExtensionContext) {
		if (process.platform !== "linux") throw new Error("This extension requires Linux with PipeWire.");
		const recorderCommand = findExecutable("pw-record");
		if (!recorderCommand) throw new Error("Install PipeWire's pw-record command first.");
		const whisper = findExecutable("whisper-cli");
		if (!whisper) throw new Error("Install whisper.cpp and make sure whisper-cli is on your PATH.");

		const model = process.env.PI_DICTATION_MODEL || join(homedir(), ".local/share/pi-dictation/ggml-base.bin");
		if (!isAbsolute(model)) throw new Error("PI_DICTATION_MODEL must be an absolute path.");
		if (!statSync(model, { throwIfNoEntry: false })?.isFile()) {
			throw new Error(`Whisper model not found at ${model}. Set PI_DICTATION_MODEL or see the extension README.`);
		}
		accessSync(model, constants.R_OK);
		const language = process.env.PI_DICTATION_LANGUAGE || "auto";
		const target = process.env.PI_DICTATION_TARGET;
		const dir = mkdtempSync(join(tmpdir(), "pi-dictation-"));
		const audio = join(dir, "recording.wav");
		const output = join(dir, "transcript");
		let recorder: ReturnType<typeof spawn>;
		try {
			recorder = spawn(recorderCommand, [
				"--rate=16000", "--channels=1", "--format=s16",
				...(target ? [`--target=${target}`] : []), audio,
			], { stdio: ["ignore", "ignore", "pipe"] });
		} catch (error) {
			rmSync(dir, { recursive: true, force: true });
			throw error;
		}

		const recording: Recording = { recorder, abort: new AbortController(), phase: "recording" };
		active = recording;
		let stderr = "";
		let recorderError: Error | undefined;
		recorder.stderr?.setEncoding("utf8").on("data", (text: string) => {
			stderr = (stderr + text).slice(-4096);
		});
		recorder.on("error", (error) => { recorderError = error; });
		const closed = new Promise<number | null>((resolve) => recorder.once("close", resolve));
		recording.timer = setTimeout(() => transcribe(recording, ctx), MAX_RECORDING_MS);
		ctx.ui.setStatus(STATUS, useSpace
			? "Voice: recording (Space on empty editor or F9 to stop, /voice cancel to discard)"
			: "Voice: recording (F9 to stop, /voice cancel to discard)");

		recording.done = (async () => {
			try {
				const code = await closed;
				clearTimeout(recording.killTimer);
				if (recording.abort.signal.aborted) return;
				if (recorderError) throw recorderError;
				// Some PipeWire versions finalize the WAV on SIGINT but exit 1 because
				// the stream did not drain naturally. Only accept that on a requested stop.
				const stoppedCleanly = code === 0 || (code === 1 && !stderr.trim());
				if (recording.phase !== "transcribing" || !stoppedCleanly) {
					const detail = errorText(stderr);
					throw new Error(`Recording stopped unexpectedly (${code === null ? "terminated by signal" : `exit ${code}`})${detail ? `: ${detail}` : ". Check your PipeWire input."}`);
				}
				// 16 kHz, 16-bit mono: ignore recordings shorter than about a quarter second.
				if ((statSync(audio, { throwIfNoEntry: false })?.size ?? 0) < 8_000) {
					ctx.ui.notify("Voice: no audio captured. Check the selected input or try a longer recording.", "warning");
					return;
				}
				const result = await pi.exec(whisper, [
					"--model", model, "--file", audio, "--language", language,
					"--no-prints", "--output-txt", "--output-file", output,
				], { signal: recording.abort.signal, timeout: 180_000, maxBuffer: 256 * 1024 });
				if (recording.abort.signal.aborted) return;
				if (result.code !== 0) {
					const detail = errorText(result.stderr);
					throw new Error(result.killed ? "Transcription exceeded its time or output limit." : `Whisper exited with code ${result.code}${detail ? `: ${detail}` : "."}`);
				}
				const text = readFileSync(`${output}.txt`, "utf8").replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/gu, " ").trim();
				if (text) ctx.ui.pasteToEditor(text);
				else ctx.ui.notify("Voice: no speech transcribed.", "warning");
			} catch (error) {
				if (!recording.abort.signal.aborted) ctx.ui.notify(`Voice: ${errorText(String(error))}`, "error");
			} finally {
				clearTimeout(recording.timer);
				clearTimeout(recording.killTimer);
				active = undefined;
				try {
					rmSync(dir, { recursive: true, force: true });
				} catch {
					if (!shuttingDown) ctx.ui.notify(`Voice: could not delete temporary files at ${dir}.`, "warning");
				}
				if (!shuttingDown) ctx.ui.setStatus(STATUS, undefined);
			}
		})();
	}

	function toggle(ctx: ExtensionContext) {
		if (ctx.mode !== "tui" || shuttingDown) return;
		if (active) {
			transcribe(active, ctx);
			return;
		}
		try {
			start(ctx);
		} catch (error) {
			ctx.ui.notify(`Voice: ${errorText(String(error))}`, "error");
		}
	}

	pi.registerCommand("voice", {
		description: "Start/stop local dictation, or discard with /voice cancel",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") return;
			switch (args.trim()) {
				case "": toggle(ctx); break;
				case "cancel":
					if (active) {
						cancel(active);
						ctx.ui.setStatus(STATUS, "Voice: cancelling…");
					}
					break;
				default: ctx.ui.notify("Usage: /voice [cancel]", "warning");
			}
		},
	});
	pi.registerShortcut("f9", { description: "Start/stop local dictation", handler: async (ctx) => toggle(ctx) });
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui" || !useSpace) return;
		const previous = ctx.ui.getEditorComponent();
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			const editor = previous?.(tui, theme, keybindings) ?? new CustomEditor(tui, theme, keybindings);
			const handleInput = editor.handleInput.bind(editor);
			editor.handleInput = (data) => {
				// Only intercept a plain Space in the focused, empty prompt editor.
				if (matchesKey(data, "space") && editor.getText() === "" &&
					(active?.phase === "recording" || (!active && ctx.isIdle()))) {
					if (!isKeyRepeat(data)) toggle(ctx);
					return;
				}
				handleInput(data);
			};
			return editor;
		});
	});
	pi.on("session_shutdown", async () => {
		shuttingDown = true;
		if (!active) return;
		const recording = active;
		cancel(recording);
		await recording.done;
	});
}
