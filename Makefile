# hlwmi — the operator-priority API gateway for herbstluftwm.
#
# bunli standalone binary like herbctl/polyframes. Per the dots
# HACKING quirks: ALWAYS build with a timeout (TIMEOUT ?= 180).
#
#   make test         bun test
#   make completions  re-witness + enroll the completion surface
#   make build        bunli build (the witness check runs first — a
#                     changed witness or missing utility FAILS it)
#   make install      build + install to the dots opencode package
#                     (~/dots/opencode/.local/bin/hlwm) + stow + bash
#                     completion wiring

TIMEOUT ?= 180
BIN := ~/dots/opencode/.local/bin/hlwm
COMPLETION := ~/dots/opencode/.local/share/bash-completion/completions/hlwm

.PHONY: help test completions check-witness build install stow completion clean

help:
	@echo "  make test          bun test"
	@echo "  make completions   witness + enroll the completion surface"
	@echo "  make build         bunli build (witness-checked)"
	@echo "  make install       build + install to the dots opencode package + stow"
	@echo "  make clean         remove dist"

test:
	bun test

completions:
	bun scripts/witness.ts write

check-witness:
	bun scripts/witness.ts check

build: check-witness
	@bun run build
	@if [ -f dist/index ] && [ ! -f dist/hlwm ]; then mv dist/index dist/hlwm; fi

install: build
	@install -m 0755 dist/hlwm $(BIN)
	@$(MAKE) completion
	@$(MAKE) stow

stow:
	stow -R -t $$HOME -d $$HOME/dots opencode

completion:
	@mkdir -p $(dir $(COMPLETION))
	@printf '%s\n' \
	  '# hlwm bash completion — delegates to the enrolled surface (hlwm complete).' \
	  '_hlwm_completions() {' \
	  '    local cur candidates' \
	  '    cur="$$2"' \
	  '    candidates="$$(hlwm complete "$$cur" 2>/dev/null | tr "\n" " ")"' \
	  '    COMPREPLY=( $$(compgen -W "$$candidates" -- "$$cur") )' \
	  '}' \
	  'complete -F _hlwm_completions hlwm' > $(COMPLETION)
	@echo "bash completion wired → $(COMPLETION)"

clean:
	rm -rf dist
