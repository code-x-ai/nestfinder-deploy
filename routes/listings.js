const express = require('express');
const router = express.Router();
const Listing = require('../models/Listing');
const multer = require('multer');
const path = require('path');
const cloudinary = require('cloudinary').v2;

// Configure Cloudinary
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

// Multer memory storage (files are kept as buffers)
const storage = multer.memoryStorage();
const upload = multer({ storage });

// Helper: upload a buffer to Cloudinary
const uploadToCloudinary = (buffer, folder, publicId, resourceType = 'image') => {
  return new Promise((resolve, reject) => {
    cloudinary.uploader.upload_stream(
      { folder, public_id: publicId, resource_type: resourceType },
      (error, result) => {
        if (error) reject(error);
        else resolve(result.secure_url);
      }
    ).end(buffer);
  });
};

// Helper: delete a file from Cloudinary by public ID
const deleteFromCloudinary = async (publicId, resourceType = 'image') => {
  try {
    await cloudinary.uploader.destroy(publicId, { resource_type: resourceType });
    console.log(`Deleted Cloudinary file: ${publicId}`);
  } catch (err) {
    console.error('Cloudinary delete error:', err);
  }
};

// Helper: extract public ID from Cloudinary URL
const getPublicIdFromUrl = (url) => {
  const parts = url.split('/upload/');
  if (parts.length < 2) return null;
  let publicIdWithExt = parts[1];
  // Remove version prefix if present (e.g., v1234567890/)
  const versionIndex = publicIdWithExt.indexOf('/');
  if (versionIndex !== -1) {
    publicIdWithExt = publicIdWithExt.substring(versionIndex + 1);
  }
  // Remove file extension
  return publicIdWithExt.replace(/\.[^/.]+$/, "");
};

// 1. CREATE LISTING (POST)
router.post('/', 
  upload.fields([
    { name: 'coverImage', maxCount: 1 },
    { name: 'galleryImages', maxCount: 5 },
    { name: 'video', maxCount: 1 }
  ]),
  async (req, res) => {
    try {
      const files = req.files || {};

      // Cover image is required
      if (!files.coverImage || files.coverImage.length === 0) {
        return res.status(400).json({ message: "Cover Image is required." });
      }

      // Upload cover image
      const coverBuffer = files.coverImage[0].buffer;
      const coverUrl = await uploadToCloudinary(coverBuffer, 'nestfinder/cover', `cover_${Date.now()}`);

      // Upload gallery images
      let galleryUrls = [];
      if (files.galleryImages) {
        for (const file of files.galleryImages) {
          const url = await uploadToCloudinary(file.buffer, 'nestfinder/gallery', `gallery_${Date.now()}_${Math.random()}`);
          galleryUrls.push(url);
        }
      }

      // Upload video (if any)
      let videoUrl = '';
      if (files.video && files.video.length > 0) {
        const videoBuffer = files.video[0].buffer;
        videoUrl = await uploadToCloudinary(videoBuffer, 'nestfinder/video', `video_${Date.now()}`, 'video');
      }

      // Parse amenities
      let parsedAmenities = [];
      if (req.body.amenities) {
        try { parsedAmenities = JSON.parse(req.body.amenities); }
        catch (e) { parsedAmenities = []; }
      }

      const listing = new Listing({
        title: req.body.title,
        location: req.body.location,
        price: req.body.price,
        type: req.body.type,
        description: req.body.description || "",
        listingType: req.body.listingType,
        bhk: req.body.bhk,
        area: req.body.area,
        amenities: parsedAmenities,
        showMap: req.body.showMap === 'true',
        imageUrl: coverUrl,
        galleryImages: galleryUrls,
        videoUrl: videoUrl,
        ownerEmail: req.body.ownerEmail
      });

      const newListing = await listing.save();
      res.status(201).json(newListing);

    } catch (err) {
      console.error("SERVER ERROR:", err);
      res.status(500).json({ message: "Server Error: " + err.message });
    }
  }
);

// 2. GET ALL LISTINGS (unchanged)
router.get('/', async (req, res) => {
  try {
    const { search, listingType, propertyType } = req.query;
    let query = {};

    if (search) {
      query.$or = [
        { location: { $regex: search, $options: 'i' } },
        { title: { $regex: search, $options: 'i' } }
      ];
    }
    if (listingType && listingType !== "All") {
      query.listingType = listingType;
    }
    if (propertyType && propertyType !== "All") {
      query.type = propertyType;
    }

    const listings = await Listing.find(query).sort({ createdAt: -1 });
    res.json(listings);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// 3. GET SINGLE LISTING (unchanged)
router.get('/:id', async (req, res) => {
  try {
    const listing = await Listing.findById(req.params.id);
    res.json(listing);
  } catch (err) {
    res.status(404).json({ message: "Not found" });
  }
});

// 4. GET USER LISTINGS (unchanged)
router.get('/user/:email', async (req, res) => {
  try {
    const listings = await Listing.find({ ownerEmail: req.params.email }).sort({ createdAt: -1 });
    res.json(listings);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// 5. DELETE LISTING (unchanged)
router.delete('/:id', async (req, res) => {
  try {
    await Listing.findByIdAndDelete(req.params.id);
    res.json({ message: "Deleted" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// 6. UPDATE LISTING (PUT) – with Cloudinary support
router.put('/:id',
  upload.fields([
    { name: 'coverImage', maxCount: 1 },
    { name: 'galleryImages', maxCount: 5 },
    { name: 'video', maxCount: 1 }
  ]),
  async (req, res) => {
    try {
      const files = req.files || {};
      const listingId = req.params.id;

      const oldListing = await Listing.findById(listingId);
      if (!oldListing) return res.status(404).json({ message: "Listing not found" });

      if (oldListing.ownerEmail !== req.body.ownerEmail) {
        return res.status(403).json({ message: "Unauthorized" });
      }

      // --- Handle Cover Image ---
      let coverImageUrl = oldListing.imageUrl;
      if (files.coverImage && files.coverImage.length > 0) {
        // Delete old cover from Cloudinary
        if (oldListing.imageUrl) {
          const publicId = getPublicIdFromUrl(oldListing.imageUrl);
          if (publicId) await deleteFromCloudinary(publicId);
        }
        const coverBuffer = files.coverImage[0].buffer;
        coverImageUrl = await uploadToCloudinary(coverBuffer, 'nestfinder/cover', `cover_${Date.now()}`);
      }

      // --- Handle Gallery Images ---
      let galleryUrls = oldListing.galleryImages || [];

      // If the frontend sends galleryToKeep, delete those not in the list
      if (req.body.galleryToKeep) {
        try {
          const toKeep = JSON.parse(req.body.galleryToKeep);
          const toDelete = galleryUrls.filter(url => !toKeep.includes(url));
          for (const url of toDelete) {
            const publicId = getPublicIdFromUrl(url);
            if (publicId) await deleteFromCloudinary(publicId);
          }
          galleryUrls = toKeep;
        } catch (e) {
          console.error("Error parsing galleryToKeep:", e);
        }
      }

      // Add newly uploaded gallery images
      if (files.galleryImages && files.galleryImages.length > 0) {
        for (const file of files.galleryImages) {
          const url = await uploadToCloudinary(file.buffer, 'nestfinder/gallery', `gallery_${Date.now()}_${Math.random()}`);
          galleryUrls.push(url);
        }
      }

      // --- Handle Video ---
      let videoUrl = oldListing.videoUrl;

      // If frontend sends removeVideo: true, delete existing video
      if (req.body.removeVideo === 'true') {
        if (oldListing.videoUrl) {
          const publicId = getPublicIdFromUrl(oldListing.videoUrl);
          if (publicId) await deleteFromCloudinary(publicId, 'video');
        }
        videoUrl = '';
      }

      // If a new video is uploaded, replace
      if (files.video && files.video.length > 0) {
        if (oldListing.videoUrl) {
          const publicId = getPublicIdFromUrl(oldListing.videoUrl);
          if (publicId) await deleteFromCloudinary(publicId, 'video');
        }
        const videoBuffer = files.video[0].buffer;
        videoUrl = await uploadToCloudinary(videoBuffer, 'nestfinder/video', `video_${Date.now()}`, 'video');
      }

      // Parse amenities
      let parsedAmenities = oldListing.amenities;
      if (req.body.amenities) {
        try { parsedAmenities = JSON.parse(req.body.amenities); }
        catch (e) { parsedAmenities = []; }
      }

      const updatedData = {
        title: req.body.title || oldListing.title,
        location: req.body.location || oldListing.location,
        price: req.body.price || oldListing.price,
        type: req.body.type || oldListing.type,
        description: req.body.description || oldListing.description,
        listingType: req.body.listingType || oldListing.listingType,
        bhk: req.body.bhk || oldListing.bhk,
        area: req.body.area || oldListing.area,
        showMap: req.body.showMap === 'true',
        amenities: parsedAmenities,
        imageUrl: coverImageUrl,
        galleryImages: galleryUrls,
        videoUrl: videoUrl
      };

      const updatedListing = await Listing.findByIdAndUpdate(listingId, updatedData, { new: true });
      res.json(updatedListing);

    } catch (err) {
      console.error(err);
      res.status(500).json({ message: "Update Failed: " + err.message });
    }
  }
);

module.exports = router;