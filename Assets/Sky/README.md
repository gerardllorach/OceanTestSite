# Sky assets

- `stars.bin`: Yale Bright Star Catalogue, 5th revised edition (Hoffleit & Warren 1991, public domain), stars of
  magnitude <= 6.0 (5080). Float32 records (x, y, z, V, B-V): J2000 equatorial unit vectors, brightest first.
  Converted from bsc5.dat (http://tdc-www.harvard.edu/catalogs/bsc5.html).
- `moon.jpg`: NASA Scientific Visualization Studio, CGI Moon Kit (LRO LROC WAC colour mosaic, 1k, public domain),
  https://svs.gsfc.nasa.gov/4720. Equirectangular, longitude 0 (near side) in the centre, east to the right.
- `flare/*.jpg`: lens flare sprites of the Virtual Globe of the Barcelona World Race (Gerard Llorach, 2015,
  https://github.com/gerardllorach/VirtualGlobeBarcelonaWorldRace, `images/sunRays.jpg`, `images/sunFlare0-5.jpg`),
  used by `LensFlare.js`. Packed into one atlas at load time.
