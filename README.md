# Voice dictation for Pi

A Linux/PipeWire extension that records the default microphone and transcribes locally with [whisper.cpp](https://github.com/ggml-org/whisper.cpp).

## Privacy and retention

- **Audio stays on this machine.** `pw-record` writes a WAV file in a private `pi-dictation-*` directory under the system temp directory (`$TMPDIR`, usually `/tmp`). `whisper-cli` reads it and writes a temporary transcript there. The extension has no network calls, telemetry, or dictation history. The one-time model download connects to Hugging Face but does not send audio.
- **Temporary files are deleted** after transcription, cancellation, or clean Pi shutdown. A crash or forced kill can leave them behind. Deletion is not secure erasure.
- **The draft isn't sent automatically.** If you submit the text, Pi treats it like a typed prompt: it normally saves it in `~/.pi/agent/sessions/` and sends it to your configured model provider. `pi --no-session` disables Pi's local session file, not transmission to a remote model provider.
- **Git tracks the extension code, not your recordings or transcripts.** The default temporary files and model live outside this repository.

## Setup on CachyOS / Arch

`pw-record` comes with PipeWire. If `whisper-cli` is not already on your `PATH`, you can install it from the AUR (review the PKGBUILD first) or build it using the upstream instructions:

```bash
paru -S whisper.cpp-git
install -d "$HOME/.local/share/pi-dictation"
curl --fail --location --output "$HOME/.local/share/pi-dictation/ggml-base.bin" \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin
```

If you're using it through `pi-config`, the parent package already lists this extension. Restart Pi or run `/reload`. To try a standalone checkout without installing it, run `pi -e ./index.ts` from the extension repository.

## Use

- Press **F9** to start, speak, then press **F9** again to stop. If your terminal intercepts F9, use `/voice` to start and `/voice` again to stop.
- The transcript is inserted at the editor cursor. Review it and press **Enter** when you want to send it. Use F9 rather than the slash command to keep an existing draft.
- Use `/voice cancel` to discard the current recording or cancel transcription. Recording automatically stops after two minutes.

Set these environment variables **before** starting Pi if you need to override the defaults:

| Variable | Default |
| --- | --- |
| `PI_DICTATION_MODEL` | `~/.local/share/pi-dictation/ggml-base.bin` (overrides must use an absolute path) |
| `PI_DICTATION_LANGUAGE` | `auto` (set `en`, `fr`, etc. to fix the language) |
| `PI_DICTATION_TARGET` | PipeWire's default source (override with a source node name or serial) |

If Pi captures the wrong input, set the default microphone under **KDE System Settings → Sound → Input**. Use `wpctl status` to see which source is currently selected.
