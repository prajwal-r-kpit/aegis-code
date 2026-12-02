# Aegis Code icons

The provisional Aegis Code mark is a shield containing an A. Development, nightly, and production raster icons use teal, indigo, and dark backgrounds respectively. These are independent fork assets, not upstream T3 branding.

## Reproduce the provisional assets

With Python 3 and Pillow installed through your approved software channel:

```sh
python3 scripts/export-aegis-icons.py
```

This generates desktop/web PNG and ICO files, copies development icons to `apps/web/public`, and replaces the SVG mark layers in the inherited Icon Composer projects. Existing filenames are retained so upstream asset mapping and packaging remain compatible.

The Python exporter is the source of truth for these provisional raster assets. It does not reproduce Apple's Icon Composer rendering byte-for-byte. Consequently, the inherited `vp run icons:check` is not a validation command for these assets.

The upstream Icon Composer exporter (`vp run icons:export`) requires macOS and Icon Composer 2+. Do not run it over the provisional files until the fork's native icon designs and export pipeline have been approved. The inherited project backgrounds and annotations also need a design review before native macOS/mobile distribution.

Mobile adaptive icons, splash artwork, store assets, and marketing screenshots are not rebranded by the provisional exporter. Mobile and marketing distribution are not part of this initial baseline.

## macOS safe area

The provisional macOS PNG is 1024×1024 with an 824×824 icon body inset by 100 pixels. It has no native Icon Composer shadow. Signed macOS releases require a native icon/export review.
