-- Pixel size of an image file, as displayed (after the EXIF orientation), set by the worker with
-- its previews (UL-266). Null for other files.

-- AlterTable
ALTER TABLE "files" ADD COLUMN     "height" INTEGER,
ADD COLUMN     "width" INTEGER;
