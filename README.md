# Rotoscope SP10 test viewer

Public test viewer for Rotoscope spike SP10. The clips on the live site are synthetic. They are generated in GitHub Actions by `spikes/sp10-viewer/make_clips.py` on Ubuntu 24.04, with ffmpeg from apt, NumPy 1.26.4, and Pillow 13.0.0. This repository does not contain the original media files.

Live site: https://spacepirate81.github.io/rotoscope-sp10-viewer/

The page version stamp is this repository's commit. It is not `7347a6f`.

`spikes/sp10-viewer/expected_byte_totals.json` holds the per-clip byte totals from the original Rotoscope media manifest. The Pages workflow checks JPEG and MP4 magic bytes, compares those totals, and still deploys if the totals differ. Generated clips are not byte-identical to the originals.

The site source (`index.html`, `sp10.js`, `_headers`, and the JSON files) lives in `spikes/sp10-viewer/site/`. `make_clips.py` writes media into that folder, and the workflow uploads that folder so `index.html` is at the site root.
