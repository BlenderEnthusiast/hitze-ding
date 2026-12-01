# Landscape material update 1.1.2

Extract the contents into your current hitze-ding folder containing index.html. Allow the folders to merge and replace the included files, then reload the website with Ctrl+F5. For GitHub Pages, commit and push the extracted files together.

The included ground model and lightmap match lighting revision e8f48dd80bb9171b. They contain one PBR-baked ground surface with freshly calculated shadows from the campus buildings and high-detail trees. Older landscapes with coincident ground surfaces use the surviving baked material with scene lighting until their next lighting bake.

Leaf and grass cutouts write depth so closer foliage hides more distant foliage. Ground colour textures retain up to 4096 pixels in the optimized shared model.

For subsequent Blender exports, install tools/blender/Stratum-Campus-Exporter-1.1.2.zip through Preferences → Get Extensions → Install from Disk. Export only followed by Bake-Campus.cmd is supported. The updated baker removes coincident original faces beneath their PBR-baked copy before calculating lighting.

The supplied low tier was rebuilt by retaining complete leaf cards and uses scene lighting for foliage. The ground lightmap includes shadows from the high-detail vegetation.

The viewer update removes the world grid, axes overlay and Grid button in both 3D and fallback views. The protected surroundings ground uses full roughness with weak specular response and its sky reflections disabled.
