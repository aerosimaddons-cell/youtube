# ReelVault Converter API

Dockerized Node.js API for the ReelVault local-first video library.

## Endpoints

- `GET /health` — service health check
- `GET /api/info?url=<youtube-url>` — video title, uploader, thumbnail, duration, and available qualities
- `POST /api/download` — downloads an MP4 and streams it back
- `POST /api/convert` — backwards-compatible alias for older ReelVault builds

Example request:

```json
{ "url": "https://www.youtube.com/watch?v=VIDEO_ID", "quality": 720 }
```

## Deploy

Deploy this folder as a Docker service. On Railway, set the service's **Root Directory** to `/converter`; Railway will detect `converter/Dockerfile`.

Set these variables:

- `ALLOWED_ORIGINS` — comma-separated exact HTTPS origins of the ReelVault frontend, e.g. `https://your-site.pages.dev`
- `MAX_CONCURRENT` — optional concurrent conversion limit (default `1`)

The service listens on `0.0.0.0:$PORT`.

## Limits and storage

- YouTube video URLs only; playlists are rejected.
- Maximum video duration: 2 hours.
- Maximum output size: 1.5 GB.
- One conversion at a time by default.
- Temporary files are deleted after streaming; the converter does not keep a permanent video library or database.
- The ReelVault browser app stores imported video files locally on the user's device.

Use only for videos you own or have permission to download. Hosting providers may impose memory, CPU, bandwidth, and execution limits; free tiers may not be suitable for long or high-resolution conversions.
