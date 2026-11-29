---
'@shumoku/core': patch
'@shumoku/renderer': patch
---

Keep large topology drags responsive by coalescing pointer updates, deferring container and settled edge routing until release, and holding the SVG view box steady during movement.
