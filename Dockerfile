FROM node:22-slim

# Install Python, ffmpeg, unzip (for Deno), and yt-dlp
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    python3-venv \
    ffmpeg \
    ca-certificates \
    curl \
    unzip \
    && rm -rf /var/lib/apt/lists/*

# Install Deno (required JS runtime for yt-dlp EJS challenge solver)
RUN curl -fsSL https://deno.land/install.sh | DENO_INSTALL=/usr/local sh

# Link python to python3
RUN ln -s /usr/bin/python3 /usr/bin/python

# Install latest yt-dlp with default extras (includes yt-dlp-ejs)
RUN pip3 install --no-cache-dir --break-system-packages -U "yt-dlp[default]"

WORKDIR /app

COPY package*.json ./
RUN npm install --production

COPY . .

ENV PORT=3000
EXPOSE 3000

CMD ["node", "server.js"]
