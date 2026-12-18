FROM mcr.microsoft.com/playwright:v1.58.2-noble

WORKDIR /app

# Install app deps
COPY package.json package-lock.json* ./
RUN npm init -y >/dev/null 2>&1 || true
RUN npm i playwright@1.58.2

# Copy bot
COPY server.mjs ./

ENV PORT=8080
ENV PROFILE_BASE=/data/chrome-profile

EXPOSE 8080

CMD ["node", "server.mjs"]
