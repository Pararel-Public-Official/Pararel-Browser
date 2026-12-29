# Preset backgrounds

Images in this folder are offered as preset backgrounds in
Settings → Background (tab bar / home screen). The main process
scans this folder every time the settings panel asks, so adding a
preset is just dropping a file in here:

- Supported formats: `.jpg`, `.jpeg`, `.png`, `.webp`, `.gif`,
  `.bmp`, `.avif`, `.svg`
- The file name becomes the label shown under the thumbnail
  (`my-photo.jpg` → "My photo"), so name files descriptively.
- Landscape images around 1920×1200 work best; the image is
  shown with `background-size: cover`, centre-cropped.
- Keep each file under 24 MB.

In a development checkout, a newly added file shows up the next
time the settings panel is opened. In a packaged build the folder
is inside the app bundle, so new presets ship with the next build
(`src/**/*` is already included by electron-builder).

Users can also pick any image of their own from the same settings
section; those are copied into `userData/backgrounds/` and are not
part of this folder.
