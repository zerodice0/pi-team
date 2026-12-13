# VIDEO.md format

`probe` writes this skeleton; `video-editor` fills it in. Headings stay in English; write the text in the language of the request.

## Marks
| Mark | Meaning |
|---|---|
| `[M]` | measured, copied from tool output |
| `[D]` | detected; depends on a threshold, so it is a candidate |
| `[C]` | computed from measured values |
| `[J]` | judgement from looking at frames; name the files and frame range, and the strip step for motion |
| `[?]` | not verified |

## Frames and time
- Frame number: 0-based position of the decoded frame in display order. A shot is the closed range `[start, end]`; its length is `end - start + 1`.
- Cut at frame N: N is the first frame of the new shot.
- Shot start and end times come from integer timestamps and the stream's time_base. A shot ends where the next one starts; the last shot's end is `[C]`.
- Convert a frame range to milliseconds only for a constant frame rate (`frames * 1000 / fps`), and say so; with variable frame rate give the frame numbers and the measured times.

## Sections
1. How to read this file (marks, single editor).
2. Source facts: stream, frame rate, time_base, frame count, variable frame rate, warnings (rotation, non-square pixels, interlacing, HDR).
3. Audio: loudness, true peak, silences on the container timeline with computed frame ranges (none when no video frame falls inside), or "No audio stream".
4. Storyboard: the start, middle and last frame of each shot embedded as images by shot ID.
5. Shots: one row per shot.
6. Shot details: per shot, motion ranges, transitions, on-screen text (appear and hold frames), audio sync, production spec.
7. Unverified.
8. Change log.

## Shot table columns
| Column | Content |
|---|---|
| ID | `SH010`, `SH020`, ... in steps of 10 so a shot can be added between; never renumber a handed-over ID |
| Frames, Count | start-end and length |
| Start s, End s | seconds |
| Cut score `[D]` | scene-change score at the cut |
| Images | start, middle, end frame files |
| Content `[J]` | what the shot shows and the camera |
| Method `[J]` | how it will be made: edit of footage, ffmpeg filter or script (`video-editor`, see `code-video-production`), 3D (`modeler`), OpenToonz 2D (`animator`), UI motion (`motion-designer`) |
| Owner `[J]` | role that makes or reviews the shot |
| Status | `open`, `in progress`, `done`, with what differs from the reference |

Cells hold one line; `|`, backticks and line breaks from the video are escaped by the script.

## Example (filled by video-editor)
```
| SH020 | 36-89 | 54 | 1.201200 | 3.003000 [M] | 1.0000 | `frames/f000036.jpg`, ... | [J] white card, static camera, title fades in (frames 40-47 of strip step 1) | [J] ffmpeg drawtext + fade | [J] video-editor | open |

### SH020 (frames 36-89)
- Motion ranges: [J] title opacity rises in frames 40-47 (8 frames, 267 ms at 30000/1001 fps), holds to frame 83; strip `strip_f000036-000089_step1.jpg`
- Transitions: [J] hard cut in, 6-frame fade out (frames 84-89)
- On-screen text: [J] "Hello", appears frame 40, holds to 83
- Audio sync: [J] tone starts at frame 36 (silence list in Audio)
- Production spec: [J] 1280x720, black text on #FFFFFF, fade by linear opacity per frame
```
