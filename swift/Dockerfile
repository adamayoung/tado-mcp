# The Swift server's image. Not deployed: the live server is still built from ../Dockerfile.
#
#   docker build -t tado-mcp:swift swift/

# ---- build stage -----------------------------------------------------------
FROM swift:6.4.4-noble AS build
WORKDIR /app

# Dependencies first, compiled for empty stand-ins for our own targets, so this slow layer (minutes)
# is reused until Package.swift or Package.resolved changes.
COPY Package.swift Package.resolved ./
RUN swift package resolve --force-resolved-versions
RUN for target in Sources/TadoKit Sources/TadoOAuth Sources/TadoTools Sources/TadoMCPServer Tests/TestSupport \
      Tests/TadoKitTests Tests/TadoOAuthTests Tests/TadoToolsTests Tests/TadoMCPServerTests; do \
      mkdir -p "$target" && touch "$target/Empty.swift"; \
    done \
 && mkdir Sources/TadoMCP && touch Sources/TadoMCP/main.swift \
 && swift build -c release --product TadoMCP --static-swift-stdlib -Xlinker --strip-debug \
 && rm -r Sources

COPY Sources Sources
# The stdlib is linked in, so the runtime image needs no Swift. Function names stay in the binary
# for backtraces; the rest of the debug info would add tens of megabytes.
RUN swift build -c release --product TadoMCP --static-swift-stdlib -Xlinker --strip-debug \
 && cp "$(swift build -c release --show-bin-path)/TadoMCP" /TadoMCP

# ---- runtime stage ---------------------------------------------------------
FROM ubuntu:noble AS runtime
# libcurl: the MCP SDK imports FoundationNetworking, though nothing here uses URLSession.
RUN apt-get update -q \
 && apt-get install -y -q --no-install-recommends ca-certificates libcurl4t64 \
 && rm -rf /var/lib/apt/lists/*

# The commit the image was built from, served on /healthz.
ARG GIT_SHA=
# A Swift trap stops the process; the backtrace in the log is the only way to find out where.
ENV HOST=0.0.0.0 \
    PORT=3000 \
    GIT_SHA=$GIT_SHA \
    SWIFT_BACKTRACE=enable=yes,color=no,swift-backtrace=/swift-backtrace

COPY --from=build /usr/libexec/swift/linux/swift-backtrace-static /swift-backtrace
COPY --from=build /TadoMCP /TadoMCP

USER 65532:65532
EXPOSE 3000
ENTRYPOINT ["/TadoMCP"]
