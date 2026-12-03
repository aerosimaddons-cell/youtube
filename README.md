# ReelVault

A local-first personal video library. The static PWA is served from the repository root; the optional MP4 converter service lives in `converter/`.

## Frontend deployment
Deploy the repository root to Cloudflare Pages. Set the converter endpoint in `config.js` to the public URL of the converter service.

## Converter deployment
Deploy `converter/` using its Dockerfile on a host that supports Docker and persistent outbound network access. Set `ALLOWED_ORIGINS` to your deployed ReelVault origin(s). The service uses yt-dlp and FFmpeg to convert eligible YouTube videos to MP4. Only convert videos you own or have permission to download.

The converter endpoint is not configured by default; set `window.REELVAULT_CONVERTER_API` in `config.js` before deploying the frontend.
