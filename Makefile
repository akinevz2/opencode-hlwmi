# hlwmi — the operator-priority API gateway for herbstluftwm.
#
# bunli standalone binary like herbctl/polyframes. Per the dots
# HACKING quirks: ALWAYS build with a timeout (TIMEOUT ?= 180).
#
# DEPLOYMENT (v0.2.1): the source-based route lives in the dots
# package adapter — dots/opencode/.local/share/depends/hlwmi/Makefile
# (sources: the submodule dots/opencode/.local/share/hlwmi; artifact:
# the committed symlink dots/opencode/.local/bin/hlwm →
# ../share/hlwmi/dist/hlwm; stow-managed into $HOME). This Makefile's
# local verbs build/test the checkout; `make install` DELEGATES to
# the adapter (the dots checkout anchors the build).

TIMEOUT ?= 180
DOTS ?= $(HOME)/dots
ADAPTER := $(DOTS)/opencode/.local/share/depends/hlwmi

.PHONY: help test completions check-witness build install stow completion clean

help:
	@echo "  make test          bun test"
	@echo "  make completions   witness + enroll the completion surface"
	@echo "  make build         bunli build (witness-checked)"
	@echo "  make install       delegate to the dots adapter (build + link + completion + stow)"
	@echo "  make clean         remove dist"

test:
	bun test

completions:
	bun scripts/witness.ts write

check-witness:
	bun scripts/witness.ts check

lint:
	bun scripts/lint-invariants.ts

build: check-witness lint
	@bun run build

install:
	@test -f "$(ADAPTER)/Makefile" || { echo "no dots adapter at $(ADAPTER)" >&2; exit 1; }
	@$(MAKE) -C "$(ADAPTER)" --no-print-directory build completion
	@stow -R -t $$HOME -d "$(DOTS)" opencode

stow:
	stow -R -t $$HOME -d "$(DOTS)" opencode

clean:
	rm -rf dist hlwm hlwm.map

