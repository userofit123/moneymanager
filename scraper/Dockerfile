FROM node:22-slim
# fonts-dejavu-core: Hebrew letters (and other scripts) for pages and captchas that use the system font; without it they show as empty boxes
RUN apt-get update && apt-get install -y --no-install-recommends chromium fonts-liberation fonts-dejavu-core ca-certificates && rm -rf /var/lib/apt/lists/*
ENV PUPPETEER_SKIP_DOWNLOAD=true PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY server.js login-errors.js ./
RUN mkdir -p /debug /profiles && chown node:node /debug /profiles
VOLUME /debug
VOLUME /profiles
USER node
CMD ["node", "server.js"]
