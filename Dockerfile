# Robust container with Chromium + FFmpeg
FROM mcr.microsoft.com/playwright:v1.46.0-jammy

# ffmpeg is already present in this image, but ensure latest
RUN apt-get update && apt-get install -y ffmpeg && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json /app/package.json
RUN npm i --omit=dev

COPY server /app/server

EXPOSE 8080
CMD ["npm","start"]
