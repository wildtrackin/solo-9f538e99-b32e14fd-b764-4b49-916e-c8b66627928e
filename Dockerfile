# syntax=docker/dockerfile:1
#
# Fast-charge bench image:
#   stage 1 builds the C++17 solver core (static-ish small binary)
#   stage 2 runs the zero-dependency Node.js web server + dashboard
#
# Build:  docker compose build
# Run:    docker compose up --build
# Then open http://localhost:8080

FROM gcc:12-bookworm AS core-build
WORKDIR /build
COPY core/solver.cpp ./solver.cpp
# -O2; the core uses only the C++ standard library (no external deps).
RUN mkdir -p /out \
    && g++ -O2 -std=c++17 -Wall -Wextra -Wpedantic -static-libgcc -static-libstdc++ \
       -o /out/solver ./solver.cpp \
    && (strip /out/solver || true)

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    DATA_DIR=/app/data \
    CORE_BIN=/app/core/solver
WORKDIR /app

# C++ solver core
COPY --from=core-build /out/solver /app/core/solver
RUN chmod +x /app/core/solver

# Server + static dashboard (no npm dependencies)
COPY package.json ./package.json
COPY server ./server
COPY web ./web

# Persistent state directory (bind-mounted to ./data by docker-compose.yml)
RUN mkdir -p /app/data && chown -R node:node /app
USER node

EXPOSE 8080

HEALTHCHECK --interval=10s --timeout=6s --start-period=5s --retries=6 \
  CMD node -e "const http=require('http');const req=http.get('http://127.0.0.1:8080/api/health',r=>{process.exit(r.statusCode===200?0:1)});req.on('error',()=>process.exit(1));req.setTimeout(5000,()=>process.exit(1));"

CMD ["node", "server/server.js"]
