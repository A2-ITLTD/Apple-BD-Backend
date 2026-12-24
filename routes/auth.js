import express from 'express';
import jwt from 'jsonwebtoken';
import User from '../models/User.js';
import Admin from '../models/Admin.js';
import Setting from '../models/Setting.js';
import { grantRewardPoints } from '../lib/rewards.js';
import { authLimiter } from '../lib/rateLimiters.js';

const router = express.Router();

const createToken = (user) => {
  const payload = { id: user._id, role: user.role };
  return jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: '7d' });
};

// Health/ping — never reflect auth cookies or sensitive headers back to the client
router.get('/ping', (req, res) => {
  res.json({ ok: true, time: Date.now() });
});

// Firebase (client) provides user info after sign-in (google or email)
router.post('/firebase-login', authLimiter, async (req, res) => {
  try {
    const { email, name, image, provider } = req.body || {};
    if (!email) return res.status(400).json({ error: 'Email is required' });

    const existingUser = await User.findOne({ email });
    const update = {
      email,
      provider: provider || 'firebase',
      isVerified: true
    };
    // Firebase's display name is only an initial default. Once the customer
    // edits their profile name, keep that saved value across future logins.
    if (!existingUser?.name && name) update.name = name;
    // A user may replace their Firebase/Google avatar with a profile photo.
    // Do not reset that saved photo every time they log in or refresh auth.
    if (
      !existingUser?.image &&
      !existingUser?.imagePublicId &&
      !existingUser?.profileImageRemoved &&
      image
    ) {
      update.image = image;
    }

    const signupSettings = await Setting.findOne().select("rewardProgram").lean();
    const signupBonus = signupSettings?.rewardProgram?.enabled === false
      ? 0
      : Math.max(0, Math.floor(Number(signupSettings?.rewardProgram?.signupBonusPoints) || 0));
    try {
      await User.updateOne(
        { email },
        { $set: update, $setOnInsert: { rewardPointsBalance: 0, rewardSignupEligible: true } },
        { upsert: true },
      );
    } catch (error) {
      // Two first sign-ins can race on the unique email index. The request
      // that lost the insert race should continue as an ordinary sign-in.
      if (error?.code !== 11000) throw error;
      await User.updateOne({ email }, { $set: update });
    }
    const user = await User.findOne({ email }).populate('tags');
    if (user.rewardSignupEligible) {
      if (signupBonus > 0) {
        await grantRewardPoints(user._id, signupBonus, {
          kind: "signup",
          sourceKey: `signup:${user._id}`,
          note: "New customer signup bonus",
        });
      }
      await User.updateOne({ _id: user._id, rewardSignupEligible: true }, { $set: { rewardSignupEligible: false } });
    }

    const token = createToken(user);
    // SameSite=none + Secure required for cross-origin cookie (Vercel frontend ↔ Render backend)
    res.cookie('token', token, { httpOnly: true, sameSite: 'none', secure: true });
    res.json({ user: { email: user.email, name: user.name, role: user.role, image: user.image, tags: user.tags || [] } });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Server error' });
  }
});

// Logout by clearing the token cookie
router.post('/logout', (req, res) => {
  res.clearCookie('token', { httpOnly: true, sameSite: 'none', secure: true });
  res.json({ ok: 'Logged out successfully' });
});

// Get current user info based on token (used by frontend on page load to check if user is logged in)
router.get('/me', async (req, res) => {
  try {
    const token = req.cookies?.token;
    if (!token) return res.json({ user: null });
    
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    
    // Check if this is an admin token (has type: 'admin')
    let user;
    if (payload.type === 'admin') {
      user = await Admin.findById(payload.id).select('-hashedPassword -resetToken -resetExpires -loginAttempts');
      
      // Check if admin account is still active
      if (user && !user.isActive) {
        res.clearCookie('token');
        return res.json({ user: null, error: 'Account disabled' });
      }
    } else {
      // Regular user
      user = await User.findById(payload.id).select('-hashedPassword -resetToken -resetExpires').populate('tags');
    }
    
    if (!user) return res.json({ user: null });
    res.json({ user });
  } catch (err) {
    res.clearCookie('token');
    res.json({ user: null });
  }
});

export default router;
