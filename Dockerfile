FROM node:24.24.0-alpine3.25@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS base

# pick up alpine security fixes published after the base image was built
RUN apk upgrade --no-cache

WORKDIR /app
ENV NODE_ENV=production

##########################
FROM base AS geodeps

RUN apk add --no-cache curl cmake make g++ linux-headers
RUN apk add --no-cache gdal gdal-dev
RUN apk add --no-cache boost-dev gmp gmp-dev mpfr-dev
RUN apk add --no-cache libressl4.4-libcrypto
RUN apk add --no-cache git

# build CGAL (not yet present in alpine repos)
WORKDIR /tmp
RUN curl -L https://github.com/CGAL/cgal/releases/download/v5.6.2/CGAL-5.6.2.tar.xz -o cgal.tar.xz
RUN tar -xf cgal.tar.xz
WORKDIR /tmp/CGAL-5.6.2
RUN cmake -D CMAKE_BUILD_TYPE=Release .
RUN make
RUN make install

# build prepair from source
WORKDIR /tmp
RUN git clone https://github.com/data-fair/prepair.git
WORKDIR /tmp/prepair
RUN git checkout fix-build-filesystem
# prepair's CMakeLists declares a minimum older than what cmake 4 still accepts
RUN cmake -D CMAKE_BUILD_TYPE=Release -D CMAKE_POLICY_VERSION_MINIMUM=3.5 .
RUN make
RUN mv prepair /usr/bin/prepair

RUN prepair --help

##########################
FROM base AS nativedeps

# these are also geodeps, but we need to install them here as they pull many dependencies
RUN apk add --no-cache gmp gdal-tools
RUN apk add --no-cache boost
RUN test -f /usr/bin/ogr2ogr
COPY --from=geodeps /usr/bin/prepair /usr/bin/prepair
# COPY --from=geodeps /usr/local/lib/libCGAL.so.13 /usr/local/lib/libCGAL.so.13
COPY --from=geodeps /usr/local/include/CGAL /usr/local/include/CGAL
COPY --from=geodeps /usr/lib/libmpfr.so.6 /usr/lib/libmpfr.so.6
RUN ln -s /usr/lib/libproj.so.25 /usr/lib/libproj.so
RUN test -f /usr/lib/libproj.so
# check that geo execs actually load
RUN prepair --help

##########################
FROM base AS package-strip

RUN apk add --no-cache jq moreutils
ADD package.json package-lock.json ./
# remove version from manifest for better caching when building a release
RUN jq '.version="build"' package.json | sponge package.json
RUN jq '.version="build"' package-lock.json | sponge package-lock.json

##########################
FROM nativedeps AS installer

RUN apk add --no-cache python3 make g++
RUN npm i -g clean-modules@3.0.4 patch-package@8.0.0
COPY --from=package-strip /app/package.json package.json
COPY --from=package-strip /app/package-lock.json package-lock.json
ADD ui/package.json ui/package.json
ADD api/package.json api/package.json
ADD shared/package.json shared/package.json
ADD agent-tools/package.json agent-tools/package.json
ADD patches patches
# full deps install used for building
# also used to fill the npm cache for faster install of api deps
# install all deps including devDependencies needed for ui build
ENV NODE_ENV=development
RUN npm ci --no-audit --no-fund
RUN mkdir -p /app/shared/node_modules
RUN mkdir -p /app/api/node_modules
RUN mkdir -p /app/ui/node_modules
ENV NODE_ENV=production
ADD /api/config api/config
ADD /api/types api/types
ADD /api/doc api/doc
ADD /api/contract api/contract
RUN npm run build-types

##########################
FROM installer AS builder

ENV NODE_ENV=development
ADD ui ui
COPY --from=installer /app/ui/node_modules /app/ui/node_modules
ADD api/types api/types
ADD api/src/config.ts api/src/config.ts
ADD /api/src/ui-config.ts api/src/ui-config.ts
ADD shared shared
COPY --from=installer /app/shared/node_modules /app/shared/node_modules
ADD agent-tools agent-tools
ENV NODE_ENV=production
RUN npm run build

##########################
FROM installer AS api-installer

RUN cp -rf node_modules/@img/sharp-linuxmusl-x64 /tmp/sharp-linuxmusl-x64 && \
    cp -rf node_modules/@img/sharp-libvips-linuxmusl-x64 /tmp/sharp-libvips-linuxmusl-x64 && \
    npm ci -w api --prefer-offline --omit=dev --omit=optional --no-audit --no-fund && \
    npx clean-modules --yes "!exceljs/lib/doc/" "!**/*.mustache" && \
    mkdir -p node_modules/@img && \
    cp -rf /tmp/sharp-linuxmusl-x64 node_modules/@img/sharp-linuxmusl-x64 && \
    cp -rf /tmp/sharp-libvips-linuxmusl-x64 node_modules/@img/sharp-libvips-linuxmusl-x64
RUN mkdir -p /app/api/node_modules
RUN mkdir -p /app/shared/node_modules

##########################
FROM base AS rust-builder
RUN apk add --no-cache curl build-base gcc
RUN curl https://sh.rustup.rs -sSf | sh -s -- --default-toolchain stable -y
ENV PATH=/root/.cargo/bin:$PATH
RUN npm i -g @napi-rs/cli@3.12.0
ADD /parquet-writer parquet-writer
RUN cd parquet-writer && npm run build
ADD /xlsx-reader xlsx-reader
RUN cd xlsx-reader && npm run build
ADD /native-utils native-utils
RUN cd native-utils && npm run build

##########################
FROM nativedeps AS main

# We could copy /app whole, but this is better for layering / efficient cache use
COPY --from=api-installer /app/node_modules /app/node_modules
COPY --from=api-installer /app/api/node_modules /app/api/node_modules
COPY --from=api-installer /app/api/types /app/api/types
COPY --from=api-installer /app/api/doc /app/api/doc
COPY --from=api-installer /app/api/config /app/api/config
COPY --from=api-installer /app/shared/node_modules /app/shared/node_modules
COPY --from=builder /app/ui/dist /app/ui/dist
COPY --from=rust-builder /app/parquet-writer/package.json parquet-writer/
COPY --from=rust-builder /app/parquet-writer/*.js parquet-writer/
COPY --from=rust-builder /app/parquet-writer/*.d.ts parquet-writer/
COPY --from=rust-builder /app/parquet-writer/*.mts parquet-writer/
COPY --from=rust-builder /app/parquet-writer/*.node parquet-writer/
COPY --from=rust-builder /app/xlsx-reader/package.json xlsx-reader/
COPY --from=rust-builder /app/xlsx-reader/*.js xlsx-reader/
COPY --from=rust-builder /app/xlsx-reader/*.d.ts xlsx-reader/
COPY --from=rust-builder /app/xlsx-reader/*.node xlsx-reader/
COPY --from=rust-builder /app/native-utils/package.json native-utils/
COPY --from=rust-builder /app/native-utils/*.js native-utils/
COPY --from=rust-builder /app/native-utils/*.d.ts native-utils/
COPY --from=rust-builder /app/native-utils/*.node native-utils/
ADD /api api
ADD /shared shared

ADD package.json LICENSE ./

# npm/npx/corepack/yarn are not needed at runtime and carry their own vulnerable dependencies
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg

# BUILD.json is written by CI for every build (README.md keeps the wildcard from matching nothing):
# last, so that a build of unchanged code only adds this layer
ADD README.md BUILD.json* ./

WORKDIR /app/api

# configure node webapp environment
ENV DEBUG="db,upgrade*"

# TODO: activate this line on next major release
#USER node
VOLUME /data
EXPOSE 8080
EXPOSE 9090

CMD ["node", "--max-http-header-size", "64000", "--no-warnings", "index.ts"]
