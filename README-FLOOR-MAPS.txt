Stratum - first-floor maps fix

Install
1. Extract this ZIP into your existing hitze-ding folder containing index.html.
2. Allow the four JSON files to be replaced.
3. Commit and push those changes to main, wait for GitHub Pages to finish
   deploying, then refresh the website with Ctrl+F5.

No Blender export, lighting bake, or map precomputation is required.

What this fixes
The first-floor files for C, D, and E are published as "Erster Stock", but
the model manifest and map JSON files refer to "erster Stock". Those paths
work on a typical Windows filesystem and return HTTP 404 on GitHub Pages.

This patch corrects the paths in models/manifest.json and the three map
JSON files. It also corrects the paths to their precomputed temperature and
humidity metadata and weights, and to the original floor GLBs.

The building/floor identifiers remain unchanged so the sensors, visibility
controls, and baked-lighting lookups continue to use their existing keys.
All geometry, landscape, lighting, sensor readings, and history stay as they are.

Validation
All three floor GLBs and all 12 precomputed-data files were verified against
the files published in the repository. The fix uses their existing filenames;
no case-only file rename or binary replacement is needed.
