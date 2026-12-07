# Changes

## Unreleased

**Fixed**
- macOS: the picture no longer changes colour while a slider is dragged — the live preview came out paler than the finished picture, because the Mac's web view ignores the Display P3 mark on the graphics card's canvas
- macOS, Layers: soft brush edges (healing, retouch), Feather, Expand and Contract of a selection, Stroke, the soft edge of a content-aware fill, adjustment layers and depth blur now work — the Mac's web view has no canvas filters, so all of these came out unfiltered or did nothing
- Photos saved in Display P3 by iPhones and Macs are recognised as wide colour (their colour profile writes its name in a way that was not looked for)
- macOS: no crash when the app is started by opening files

**Changed**
- The automated tests run on the Mac too (`tests/run.sh`)
- Lytro Illum photos use the calibration the camera stores in each file (firmware 2): the white picture taken through the same lens setting evens out the darker corners and each lens's own brightness, and lines the lens grid up exactly even in dark scenes (night shots were off by several pixels)
- Lytro photos: stuck sensor pixels no longer show as coloured specks
- Lytro photos: with the depth model installed, depth is filled in where the light field alone cannot tell — smooth or dark areas — so All in focus no longer shows seams, the depth map is clean, and Click to focus works on plain surfaces. Develop → Light Field offers the download (once, shared with Layers → Depth Blur)

## 2.8.1

**Changed**
- Layers: the options bar no longer hides what does not fit — Free Transform's Apply and Cancel come first, and the rest scrolls sideways (the mouse wheel works there too)
- Layers: in a short window the tool palette takes two columns, so every tool and the two colours stay in reach
- Layers: the Layers list keeps its room under a tall Properties panel (Curves, text); Properties scrolls inside itself
- Layers: the selection's moving outline shows all its sides when the picture is shown small (only some did)
- Layers: right-click with a selection also offers Select and Mask and the large AI fill; the Fill dialog's choices can be read whole; the Keys list wraps neatly
- Library and Develop: a bottom bar that does not fit shows its buttons as icons (names in the tooltips) instead of hiding the thumbnail size or taking a second line
- Each tab keeps its own scroll position in the side panels (switching from Develop no longer opens Library or Map scrolled halfway down)

## 2.8.0

**New**
- Layers: groups (folders) with their own opacity, mask and blend mode — Pass through or put together first; drag layers onto a group, Ctrl+G, Ctrl+Shift+G
- Layers: clipping masks (Ctrl+Alt+G): a layer shown only where the layer below it shows
- Layers: Curves, Levels and Hue/Saturation (all colours or one range) adjustment layers, each with the histogram of what lies below
- Layers: gradient fill layers (linear or radial, up to eight colours), set by dragging with the gradient tool; the gradient tool paints radial ones too
- Layers: Free Transform (Ctrl+T) — resize, stretch, turn, by handles or by numbers; Distort (perspective) and Warp (sixteen points)
- Layers: a Retouch tool (O) — Dodge, Burn, Blur, Sharpen, Smudge
- Layers: brush tips (round, square, flat, chalk, spray) and pen pressure for size, opacity or both
- Layers: a Pen tool (P) with curves; paths become selections, masks, filled shapes or strokes, and can be saved with the composition
- Layers: Select and Mask — a refine brush for hair and fine edges, and Radius, Smooth, Feather, Contrast and Shift edge
- Layers: Select → Sky, People and Background beside Subject; Layer → Remove Background for any layer that shows a picture
- Layers: Content-Aware Fill with a large AI model (LaMa, 198 MB, optional download) — much better on large objects than the small model
- Layers: Image → Depth Blur — a depth model (47 MB, optional download) says what is near and far; click what should be sharp
- Layers: rulers, guides and snapping (View menu, Ctrl+R)
- Layers: text boxes with wrapping and justified lines, line height, letter spacing, italic, any installed font
- Layers: Photoshop files — File → Open Photoshop File (.psd)… and Export as .psd, with layers, groups, masks, blend modes and the common adjustment layers
- Layers: 16-bit TIFF export, put together in floating point from the photos' 16-bit renders
- Layers: ten more blend modes (linear dodge and burn, vivid, linear and pin light, hard mix, subtract, divide, darker and lighter colour)

**Changed**
- Layers: the picture is put together on the graphics card in 16-bit floating point; large exports are made piece by piece
- Layers: selections, masks and painted layers are as fine as the composition (up to 8192 pixels) instead of 2048 or 4096
- Layers: a text layer that grows keeps the edge its text is aligned to in place
- The two new AI models come from a "models-1" release on GitHub, because a repository file may not exceed 100 MB
- Tests can open the app's window on another monitor (tests\run.ps1 -Monitor 3) and wait for the editor instead of a fixed time

## 2.7.0

**New**
- A new app icon: a silver and tan camera, on every platform and in the title bar
- Layers: content-aware fill by an AI model — Edit → Content-Aware Fill (AI model), Edit → Fill…, and an "AI model" tick on the Spot Healing brush. A small fill model (MI-GAN, 28 MB; an optional download the first time, run on the graphics card) makes up what belongs in the hole. The ordinary Content-Aware Fill stays the default: the model works on a 512-pixel piece, so large fills come out soft, and it can go wrong on big objects at the edge of the picture
- AI upscaling, best quality: a second, much larger upscaling model (Real-ESRGAN x4plus, 64 MB, optional download) in Export and in the Layers export — finer detail, but several minutes for a large photo even on a fast graphics card
- Layers: content-aware fill — select something and Edit → Content-Aware Fill (Shift+Backspace) replaces it with material made from its surroundings; the Spot Healing brush (J) does the same for what is painted over. Over a photo the result goes onto a layer of its own
- Layers: a Clone Stamp (S): Alt-click where to copy from, then paint
- Layers: right-click menus — on the picture (what can be done with the selection, or with the layer under the pointer), and with a painting tool the brush's size, hardness and opacity at the pointer
- Layers: Cut, Copy, Copy Merged and Paste; Edit → Fill… and Stroke…; Select → Expand, Contract and Feather; Image → Image Size, Rotate 90° and Flip Canvas
- Layers: Export can enlarge the picture 2× with AI upscaling

## 2.6.1

**New**
- Layers: a Quick Selection tool (W): brush over a thing and the selection grows from the brush to its edges; Alt takes away. The magic wand is now on Shift+W

**Better**
- Layers: the magic wand takes a grainy or speckled area whole instead of leaving holes, its outline follows the picture's edges and is soft rather than stepped, and a line between two areas of nearly the same colour holds it back. "Refine edges" and "Fill holes" can be turned off in the options bar

## 2.6.0

**New**
- Layers works the way layer editors do: a tool palette beside the picture, an options bar and File / Edit / Image / Layer / Select menus above it, and Colour, Properties, History and Layers panels
- Layers to paint on, with a brush, an eraser, a paint bucket and a gradient, foreground and background colours, swatches and an eyedropper
- Selections: rectangle, ellipse, lasso, magic wand and Select → Subject, with add, subtract, feather, inverse; painting, filling and deleting stay inside the selection; Layer via Copy, mask from selection, crop to selection
- Layer styles: drop shadow, outer glow, outline and colour overlay; a Fill value beside Opacity; lock; drag layers to reorder them
- Merge Down, Stamp Visible, Flatten Image, Rasterize Layer, Canvas Size; adjustment presets (Black & White, Invert, Blur …); a font choice for text
- A History panel: click any earlier step to go back to it

## 2.5.0

**New**
- Updates are shown inside the app: a chip at the top when a newer version exists, what is new in it, the download's progress, and on Windows the choice to install now or when the app is closed next. Preferences → Updates turns the daily check off; a version can be skipped
- The Mac and Android apps look for updates too (Help → Check for Updates, Preferences → Updates): the Mac app downloads the new disk image and opens it, the Android app hands the new version to Android's installer
- Downloaded AI files are checked against what the installed version expects: an older or damaged copy is downloaded again, and files no version uses any more are removed
- Layers: a new tab next to Library, Develop and Map for putting pictures together from layers — photos (their Develop edits stay live), colours, text and adjustment layers, each with opacity, one of 16 blend modes, a place (move, resize, turn, mirror) and a mask painted with a brush or cut out around the subject automatically. Compositions are kept in the catalog and exported at full size as JPEG, PNG or TIFF

## 2.4.3

**New**
- Map: photos can be given a place — drag them from the filmstrip onto the map, or right-click the map; a GPX track log from a phone or GPS logger places a whole shoot by capture time. Each change can be undone, and photos can be taken off the map
- Export: "Camera metadata, without the location" keeps camera, lens and exposure data and leaves out where the photo was taken
- Export: the watermark can be a logo (a PNG, JPEG or WebP picture) instead of text
- Time-lapse: Photo → Make a Time-lapse Video… turns the selected photos, with their edits, into an MP4
- Culling: Photo → Find the Sharpest… ranks the selected shots by sharpness; the Library can sort by sharpness; focus peaking (F in Develop) marks what is sharp
- AI noise reduction: Photo → Reduce Noise with AI… cleans high-ISO photos with a neural network and saves the result as a new picture next to the original. It runs on this computer's graphics card (the fast or the power-saving one, Preferences → AI features run on); its files (88 MB) are downloaded the first time, after asking
- AI upscaling: Export → Image sizing → "Enlarge 2× with AI upscaling" (Windows and Mac apps)

## 2.4.2

**Better**
- Masks: a new mask is tinted red until one of its sliders is moved, so it can be seen where it acts; after picking Linear, Radial or Brush the panel says what to do next
- Map: when none of the photos shown has a location, the map says so instead of showing an empty world; "Show all photos" keeps the top marker fully in view
- Export: only the settings that apply to the chosen format are shown (quality, TIFF bit depth, camera metadata)
- Library: the sort controls stay in view when the toolbar is full

**Fixed**
- Map: "Show in grid" showed every photo instead of only the ones picked on the map
- Preferences: "Stop" for the watched folder is greyed out when no folder is watched

## 2.4.1

**Better**
- Lytro photos: Click to focus — press the button in Light Field and click what should be sharp
- The Light Field panel shows only the controls that apply to what is being made, with a short explanation
- A file that cannot be opened is marked "Cannot open" on its thumbnail, with the reason

**Fixed**
- "Generating previews…" no longer stays on for ever when the catalog holds a file that cannot be opened (it was tried again and again)
- The navigator no longer keeps showing a preset preview of the previous photo after moving to another one

## 2.4.0

**New**
- Lytro light-field photos (.lfr from the Illum, raw .lfp): they open like RAW files, and Develop → Light Field sets the focus and the aperture after the fact, makes a picture that is sharp from front to back, or shows the scene's depth map

## 2.3.0

**Faster**
- Exports render on the graphics card: about 20 times faster for the render itself (a fully edited 50-megapixel photo in 0.2 s instead of 4 s on a fast card). The file is the same picture to within a fraction of a level; 16-bit TIFFs and PCs without a suitable card render on the CPU as before

**Fixed**
- GPU preview: a few colours whose value landed just under mid-grey came out wrong (green or another channel far too dark) until the exact render replaced them — a rounding slip in how the colour table was packed for the graphics card

**Better**
- Develop at 100%: the sharp full-size view now follows every slider movement and pan at once (drawn on the graphics card), instead of appearing after a pause
- Noise reduction looks the same while dragging as after: the GPU preview uses the same method as the final render
- Thumbnails made in the background no longer make the open photo reload for its 1:1 view

## 2.2.1

**Fixed**
- Masking: the Subject, Sky, People, Background and Person buttons no longer stay greyed out after a mask has been found
- Masking: "Show overlay (O)" follows the O key
- A photo is marked missing only when its file is gone; an empty or damaged file says why it cannot be opened

**Better**
- macOS: shortcuts are shown with Mac keys, Option+Y works, and the settings window is called Settings
- A JPEG XL DNG opened from its embedded preview says where to turn on developing it
- The macOS disk image is published with each release (unsigned: see the release notes for how to open it)
- Content-aware fill: removing something that hung across the line between two materials (a sign in front of a roofline and the sky) now keeps wall and sky apart along one clean line, instead of letting the sky eat into the wall

## 2.2.0

**New**
- Merge to Focus Stack: photos focused at different distances become one that is sharp throughout
- Soft proof: version 4 and XYZ-based printer profiles are read, and "paper and ink" shows the paper's white and the ink's black
- The installed Windows app finds new versions on GitHub by itself (Help → Check for Updates); nothing is installed without asking
- macOS: catalog backups, rename or move, watched folder. Android: catalog backups

**Better**
- Galaxy JPEG XL DNGs open in about 9 seconds instead of 26 on a PC with 16 GB of memory (still opt-in)
- Android: the editor no longer sits under the status bar

**Platforms**
- The Mac app is now compiled and started on every change (GitHub Actions), and the Android app is started in an emulator; both came up cleanly
- The release workflow signs the Windows and Android builds when the repository holds the certificates

## 2.1.1

- The installers and Store package built by the release workflow include ffmpeg (6.1.1, GPL essentials build), as locally built ones already did; the 2.1.0 release files do not

## 2.1.0

**New**
- Rename or move files from the Library, with their sidecars; the catalog follows
- A watched folder: photos that appear there are added by themselves
- Catalog backups can be listed, made and restored from inside the app
- Soft proof against a printer profile (ICC v2), next to sRGB and Adobe RGB
- Print: paper size, orientation, margins, and fit or fill for single photos
- Merge to HDR as an editable DNG; fisheye correction; "same person as…" for people
- Display P3 photos from phones keep their colours

**Better**
- Galaxy JPEG XL DNGs: no more rings in smooth skies, correct exposure (still opt-in; the result matches the DNG's embedded preview, not the phone's separate JPEG)
- Content-aware fill is guided by what is around the hole
- GPU preview no longer shows wrong colours after switching between wide-colour and standard photos

**Platforms**
- Windows: lite installer and Store package; the Store package was run locally under its package identity
- Android: builds with the current SDK (full and lite); not yet run on a device
- macOS: code updated (model download, quit question, menus) but not compiled — no Mac was available
- Releases are built by a GitHub Actions workflow when a version tag is pushed

## 2.0.0

The first version of the native rework (no Electron): a .NET window with WebView2 on Windows, native shells for macOS and Android, one shared editor.

**Developing**
- RAW files are developed into Display P3; photos can be edited, shown and exported in wide colour, with a soft proof for sRGB and Adobe RGB
- Display P3 photos from phones (JPEG, HEIC) keep their colours
- A wavelet luminance denoiser; finer shadow encoding (no contour lines in smooth dark areas)
- Lens: a fisheye correction next to the lens profiles
- DNG files whose picture is stored as JPEG XL (Galaxy S23 and later) can be developed (experimental, off by default)

**Masks and retouching**
- Subject, Sky, People, Background and single-person masks, found on the computer; colour range, intersect and subtract; re-found per photo on paste and sync
- Content-aware fill in Spot Removal, guided by what surrounds the hole
- The Sky and People model is EfficientViT-Seg (Apache 2.0)

**Merging**
- HDR from bracketed exposures: hand-held frames aligned, moving things left out; as a finished 16-bit TIFF or as an editable linear DNG
- Panoramas, blended in two bands

**Library**
- Faces grouped by person, named by you, searchable; shown on the photo; looked for on import
- Smart collections, keyword suggestions, compare with zoom in step and sharpness scores, catalog clean-up

**Export**
- JPEG XL with EXIF; a background export queue that asks before the app closes on it

**Packaging**
- Installer, a "lite" installer that downloads the models on first use, and a Microsoft Store package

Not built or tested in this version: the macOS and Android apps with the features above (their code is updated; no Mac or Android toolchain was available).
