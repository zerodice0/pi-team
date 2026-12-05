---
name: video-edit-process
description: Use when turning recordings or rendered shots into finished videos through transcript editing, audio cleanup, captions, vertical reframing, and delivery checks.
---

# Video editing process

Keep the edit reproducible: save source metadata, word timings, edit decisions, and delivery facts.
Follow the global heavy-job rule for long renders and GPU transcription.

## 1. Protect and inventory the sources
- Treat originals as read-only. Back them up before editing, work on copies, and write proxies,
  transcripts, and renders to separate paths. Assign each source an ID and record what it contains.
- Record resolution, frame rate, audio channels, and duration with `ffprobe`. Keep the source IDs
  and timecodes with the edit decisions so you can relink to full-resolution media at export.

```sh
ffprobe -v error -show_entries stream=index,codec_type,codec_name,width,height,avg_frame_rate,channels:format=duration -of json source.mp4
```

## 2. Transcribe and make an edit map
- Transcribe with word-level timestamps using faster-whisper or WhisperX. If `shorts` is installed,
  use its ready pipeline (look beside its `SKILL.md`, often under `~/.agents/skills/shorts/`);
  otherwise run the transcription tool directly. Keep the word timings as structured data.
- Keep a glossary for people, products, and places. Correct the transcript against the audio and
  export an `.srt` or `.vtt`. Use the transcript and its source timecodes as the edit map.

## 3. Cut by text
- Pick the best takes. Remove filler and trim silences over about 0.3 seconds unless the brief says
  otherwise; keep pauses that serve the delivery. Start a little before the first word. Listen
  across each edit for clipped syllables and use a J-cut when the next audio should lead its picture.
- Work on a 540p proxy with matching timing and render at full delivery resolution from the working
  copies. Stream-copy rough cuts only when keyframes allow; re-encode for exact boundaries.
  Remap word timings from source time to the edited timeline after cuts.

```sh
ffmpeg -n -i source.mp4 -vf 'scale=-2:540' -c:v libx264 -preset fast -c:a aac proxy.mp4
ffmpeg -n -ss 00:01:12 -i source.mp4 -t 8 -c copy rough.mp4
ffmpeg -n -ss 00:01:12.230 -i source.mp4 -t 8 -c:v libx264 -crf 18 -c:a aac precise.mp4
```

## 4. Clean and level the audio
- Separate voice and music with Demucs if needed. Denoise before levelling and duck music under
  speech. Listen to the edit for intelligibility, abrupt changes, and unnatural gaps.
- Default to -14 LUFS integrated and -1 dBTP true peak for social platforms unless the brief or
  platform specifies otherwise. Measure the completed mix, not each clip in isolation.
- For two-pass `loudnorm`, run the first line on the mix. Set `I`, `TP`, `LRA`, `THRESH`, and `OFFSET`
  to its JSON values for `input_i`, `input_tp`, `input_lra`, `input_thresh`, and `target_offset`,
  respectively. Run the second line on the same mix. The final encode can change the peak, so
  measure the delivered file again.

```sh
ffmpeg -hide_banner -i edit.mp4 -map 0:a:0 -af 'loudnorm=I=-14:TP=-1:LRA=11:print_format=json' -f null -
ffmpeg -n -i edit.mp4 -c:v copy -af "loudnorm=I=-14:TP=-1:LRA=11:measured_I=$I:measured_TP=$TP:measured_LRA=$LRA:measured_thresh=$THRESH:offset=$OFFSET:linear=true:print_format=summary" -ar 48000 -c:a aac levelled.mp4
```

## 5. Build captions for the delivered frame
- Group word timings into cards of two or three words and emphasise key words. Keep captions in
  safe margins, off faces, and clear of any area reserved in the brief. Check proper nouns against
  the glossary and read along to catch mistimed cues.
- Burn in styled ASS captions or ship a separate `.srt` as requested. Check fonts and placement in a
  rendered frame before burning captions into the whole video.

## 6. Add motion, graphics, and effects
- Use the animator's OpenToonz shots, the motion-designer's UI motion, and the modeler's 3D renders,
  or add simple overlays yourself. Use one consistent colour grade per series. Check stills for
  alignment, legibility, and grading before full renders.

## 7. Repurpose for vertical
- Frame at 9:16. Track the subject or face through each shot, keep essential screen content visible,
  and place captions after cropping. Use a first frame that hooks the viewer. Make several distinct
  clips from the same source only when asked.
- The first command is a centred crop for landscape input with square pixels. Set the crop position
  per shot or track it through moving shots; do not use a centred crop blindly. Use the second
  command to burn ASS captions and encode a compatible H.264 MP4 when the brief allows it.

```sh
ffmpeg -n -i edit.mp4 -vf 'crop=18*trunc(ih/32):32*trunc(ih/32),scale=1080:1920,setsar=1' -c:v libx264 -crf 18 -c:a copy vertical.mp4
ffmpeg -n -i vertical.mp4 -vf 'ass=captions.ass' -c:v libx264 -crf 18 -preset medium -pix_fmt yuv420p -c:a aac -movflags +faststart delivery.mp4
```

## 8. Check the final files before delivery
- Watch each export at phone size. Check that its first frame works as a cover. Reread every caption
  while watching and listening. Verify duration, resolution, and codecs with `ffprobe`.
- Measure integrated loudness and true peak on each delivered file with the `loudnorm` print above
  or `ffmpeg -i delivery.mp4 -af 'ebur128=peak=true' -f null -`. Report the measured values.

## 9. Check licences and media rights
- Before using a tool, check the licence for the build or package you run, including any GPL or
  AGPL terms that apply. Check Remotion's current company-size threshold and obtain a company licence
  if the company is above it. Download only material the user has rights to use for the delivery.

## 10. Report the edit
- List sources used, cuts with source timecodes, measured loudness and true peak, the caption file,
  and output paths with `ffprobe` facts. State what you did not check.
