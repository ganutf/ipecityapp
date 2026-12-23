import { Router, Request, Response } from 'express';
import { privyAuthMiddleware, optionalPrivyAuthMiddleware, PrivyAuthRequest } from '../middleware/privyAuth';
import { storage } from '../storage';
import logger from '../logger';
import { PulseService } from '../services/PulseService';
import {
  fetchBalance,
  enrichBulkMembers,
  enrichSingleMember,
} from '../services/ProfileEnrichmentService';
import { parseIntParam, handleServiceError } from '../lib/routeHelpers';
import { sendApplicationSubmittedNotification } from '../lib/email';
import { TIMING } from '@shared/constants';
import type { PrivyLinkedAccount } from '@shared/types';
import type { Member } from '@shared/schema';

const router = Router();

// Create PulseService instance for community endpoints
const pulseService = new PulseService(storage);

async function notifyAdminsOfApplication(applicant: Member): Promise<void> {
  if (!applicant.email || !applicant.walletAddress || !applicant.ipeUsername) {
    return;
  }
  const allMembers = await storage.getAllMembers();
  const adminEmails = allMembers
    .filter((m) => m.memberType === 'admin' && m.email)
    .map((m) => m.email as string);

  await sendApplicationSubmittedNotification(adminEmails, {
    displayName: applicant.displayName,
    ipeUsername: applicant.ipeUsername,
    email: applicant.email,
    walletAddress: applicant.walletAddress,
    bio: applicant.bio,
    twitter: applicant.twitter,
    linkedin: applicant.linkedin,
    instagram: applicant.instagram,
    profileTags: applicant.profileTags,
  });
}

/**
 * POST /api/v2/auth/login
 * Exchange Privy token for member data, creating member if needed
 */
router.post('/auth/login', privyAuthMiddleware, async (req: PrivyAuthRequest, res: Response) => {
  try {
    if (!req.privyUser) {
      return res.status(401).json({ error: 'Not authenticated' });
    }

    const { id: privyId } = req.privyUser;
    const { email, walletAddress } = req.body;

    // Check if member already exists by Privy ID
    let member = await storage.getMemberByPrivyId(privyId);

    if (!member) {
      // Try linking to existing member by email or wallet — ONLY if they have no privyId yet
      // (migration case: old FID-based members who haven't been linked to Privy)
      let existingMember: Member | undefined;
      if (email) {
        existingMember = await storage.getMemberByEmail(email);
      }
      if (!existingMember && walletAddress) {
        existingMember = await storage.getMemberByWalletAddress(walletAddress);
      }

      if (existingMember && !existingMember.privyId) {
        // Safe to link — this member was never associated with a Privy account
        member = await storage.updateMember(existingMember.id, { privyId });
        logger.info('Privy account linked to migrated member via /login', {
          memberId: member.id, privyId, email,
        });
      } else if (existingMember && existingMember.privyId !== privyId) {
        logger.warn('Login attempted with email/wallet belonging to another Privy account', {
          existingMemberId: existingMember.id,
          existingPrivyId: existingMember.privyId,
          newPrivyId: privyId,
        });
        return res.status(409).json({
          error: 'ACCOUNT_CONFLICT',
          message: email && existingMember.email === email
            ? 'This email is already linked to another account. Log out and sign in with the original method, or contact an admin.'
            : 'This wallet is already linked to another account. Log out and sign in with the original method, or contact an admin.',
          conflictBy: email && existingMember.email === email ? 'email' : 'wallet',
        });
      } else {
        // Before creating: if the wallet is linked to another member as a
        // secondary (non-passport) wallet, surface a clean 409 instead of
        // letting createMemberFromPrivy fail silently on member_wallets'
        // unique constraint and returning a misleading "new user" state.
        if (walletAddress) {
          const linkedWallet = await storage.getMemberWalletByAddress(walletAddress);
          if (linkedWallet) {
            logger.warn('Login: wallet is a secondary wallet of another member', {
              linkedMemberId: linkedWallet.memberId,
              newPrivyId: privyId,
            });
            return res.status(409).json({
              error: 'ACCOUNT_CONFLICT',
              message: 'This wallet is linked to another account. Log out and sign in with the original method, or contact an admin.',
              conflictBy: 'wallet',
            });
          }
        }

        // No existing member found — create new one
        logger.info('Creating new member from Privy', {
          privyId, email, walletAddress,
        });
        member = await storage.createMemberFromPrivy(privyId, email, walletAddress);
      }
    }

    res.json({
      isMember: true,
      status: member.status,
      member,
    });
  } catch (error) {
    logger.error('Error in /login', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ error: 'Failed to process login' });
  }
});

/**
 * GET /api/v2/auth/me
 * Get current user profile and member data
 * Auto-creates member record on first request if authenticated
 */
router.get('/auth/me', optionalPrivyAuthMiddleware, async (req: PrivyAuthRequest, res: Response) => {
  try {
    if (!req.privyUser) {
      return res.status(401).json({ error: 'Not authenticated' });
    }

    let member = req.member;

    // Parse identity token to get email/wallet (official Privy approach)
    // Identity token is sent by client in 'privy-id-token' header
    let privyEmail: string | undefined;
    let privyWallet: string | undefined;
    let privyWalletType: 'external' | 'privy_embedded' | undefined;

    const idToken = req.headers['privy-id-token'] as string | undefined;
    logger.debug('Identity token check', {
      hasIdToken: !!idToken,
      idTokenLength: idToken?.length,
      privyUserId: req.privyUser.id,
    });

    if (idToken) {
      try {
        const { privy } = await import('../lib/privy');
        if (privy) {
          // Parse identity token - no extra API call needed!
          const privyUserData = await privy.users().get({ id_token: idToken });

          const linkedAccounts = (privyUserData.linked_accounts ?? []) as PrivyLinkedAccount[];
          logger.debug('Parsed identity token', {
            privyUserId: privyUserData.id,
            linkedAccounts: linkedAccounts.map(a => ({ type: a.type, address: a.address })),
          });

          // Extract email from linked accounts. Privy stores it differently
          // depending on the login method: `type: 'email'` uses `address`,
          // while OAuth providers (google_oauth, github_oauth, ...) put the
          // address in `email`. Prefer a direct email login if present, then
          // fall back to the first OAuth account that carries an email.
          const emailAccount = linkedAccounts.find(account => account.type === 'email');
          privyEmail = emailAccount?.address;
          if (!privyEmail) {
            const oauthWithEmail = linkedAccounts.find(
              account => account.type.endsWith('_oauth') && account.email
            );
            privyEmail = oauthWithEmail?.email;
          }

          // Extract wallet from linked accounts - prefer external wallets
          // (matches client-side useActiveWallet which prefers external over embedded).
          // We preserve the chosen wallet's type because the caller uses it to
          // decide whether to auto-promote the wallet to passport.
          const walletAccounts = linkedAccounts.filter(account => account.type === 'wallet');
          const externalWallet = walletAccounts.find(account => account.wallet_client_type !== 'privy');
          const embeddedWallet = walletAccounts.find(account => account.wallet_client_type === 'privy');
          if (externalWallet) {
            privyWallet = externalWallet.address;
            privyWalletType = 'external';
          } else if (embeddedWallet) {
            privyWallet = embeddedWallet.address;
            privyWalletType = 'privy_embedded';
          }
        }
      } catch (parseError) {
        logger.warn('Could not parse identity token', {
          privyId: req.privyUser.id,
          error: parseError instanceof Error ? parseError.message : String(parseError),
        });
      }
    }

    if (!member) {
      // No member found by privyId — try linking to existing member by email or wallet
      // ONLY if the member has no privyId yet (migration case)
      let existingMember: Member | undefined;

      if (privyEmail) {
        existingMember = await storage.getMemberByEmail(privyEmail);
      }

      if (!existingMember && privyWallet) {
        const walletOwner = await storage.getMemberByWalletAddress(privyWallet);
        if (walletOwner) {
          existingMember = walletOwner;
        }
      }

      if (existingMember && !existingMember.privyId) {
        // Safe to link — migrated member with no Privy account yet
        member = await storage.updateMember(existingMember.id, {
          privyId: req.privyUser.id,
        });
        logger.info('Privy account linked to migrated member', {
          memberId: member.id,
          privyId: req.privyUser.id,
          matchedBy: privyEmail ? 'email' : 'wallet',
        });
      } else if (existingMember && existingMember.privyId !== req.privyUser.id) {
        // Member already belongs to a different Privy account — refuse to
        // silently create a duplicate. User must resolve on the Privy side
        // (re-link the correct account) before we let them in.
        logger.warn('Auth/me: email/wallet matches member owned by different Privy account', {
          existingMemberId: existingMember.id,
          existingPrivyId: existingMember.privyId,
          newPrivyId: req.privyUser.id,
          matchedBy: privyEmail && existingMember.email === privyEmail ? 'email' : 'wallet',
        });
        return res.status(409).json({
          error: 'ACCOUNT_CONFLICT',
          message: privyEmail && existingMember.email === privyEmail
            ? 'This email is already linked to another account. Log out and sign in with the original method, or contact an admin.'
            : 'This wallet is already linked to another account. Log out and sign in with the original method, or contact an admin.',
          conflictBy: privyEmail && existingMember.email === privyEmail ? 'email' : 'wallet',
        });
      }

      if (!existingMember || !member) {
        // Guard against ghost rows: if neither email nor wallet is known yet
        // (identity token not delivered / not yet linked), defer creation.
        // The client re-queries /auth/me once it has identity data, at which
        // point we'll have something real to anchor the new member on.
        if (!privyEmail && !privyWallet) {
          logger.info('Deferring member creation until email or wallet is linked', {
            privyId: req.privyUser.id,
          });
          return res.json({
            isMember: false,
            status: null,
            member: null,
            memberId: null,
            privyUser: {
              id: req.privyUser.id,
              email: privyEmail,
              wallet: privyWallet,
            },
          });
        }

        // Before creating: if the wallet is linked to another member as a
        // secondary (non-passport) wallet, surface a clean 409 instead of
        // letting createMemberFromPrivy fail silently on member_wallets'
        // unique constraint and returning `isMember: false` (which the
        // client renders as a new-user onboarding wizard).
        if (privyWallet) {
          const linkedWallet = await storage.getMemberWalletByAddress(privyWallet);
          if (linkedWallet) {
            logger.warn('Auth/me: wallet is a secondary wallet of another member', {
              linkedMemberId: linkedWallet.memberId,
              newPrivyId: req.privyUser.id,
            });
            return res.status(409).json({
              error: 'ACCOUNT_CONFLICT',
              message: 'This wallet is linked to another account. Log out and sign in with the original method, or contact an admin.',
              conflictBy: 'wallet',
            });
          }
        }

        // No existing member found — auto-create new one
        logger.info('Auto-creating member for Privy user', {
          privyId: req.privyUser.id,
          email: privyEmail,
          wallet: privyWallet,
        });

        try {
          member = await storage.createMemberFromPrivy(
            req.privyUser.id,
            privyEmail,
            privyWallet,
            privyWalletType
          );
          logger.info('Member auto-created successfully', {
            memberId: member.id,
            privyId: req.privyUser.id,
          });
        } catch (createError) {
          logger.error('Failed to auto-create member', {
            privyId: req.privyUser.id,
            error: createError instanceof Error ? createError.message : String(createError),
          });
          return res.json({
            isMember: false,
            status: null,
            member: null,
            memberId: null,
            privyUser: {
              id: req.privyUser.id,
              email: privyEmail,
              wallet: privyWallet,
            },
          });
        }
      }
    } else {
      // Member exists - sync missing data from Privy
      const updates: Record<string, any> = {};

      if (!member.email && privyEmail) {
        logger.info('Syncing email from Privy to existing member', {
          memberId: member.id,
          email: privyEmail,
        });
        updates.email = privyEmail;
        updates.emailVerified = true; // Privy already verified it
      }

      // Apply non-wallet updates first
      if (Object.keys(updates).length > 0) {
        member = await storage.updateMember(member.id, updates);
      }

      // Sync wallet state from Privy: idempotently record any wallet Privy
      // reports against this member. Passport assignment is *not* automatic —
      // the user makes that choice explicitly in the id-verification wizard.
      // Auto-promotion here would silently re-attach a previously-linked
      // external wallet on every login, defeating the explicit-choice flow.
      if (privyWallet && privyWalletType) {
        try {
          await storage.linkMemberWallet({
            memberId: member.id,
            walletAddress: privyWallet,
            walletType: privyWalletType,
          });
        } catch (err) {
          logger.warn('Skipping wallet link - may belong to another member', {
            memberId: member.id,
            wallet: privyWallet,
            walletType: privyWalletType,
            reason: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    // Root admin sync: if this member's wallet owns ipecity.eth on-chain and
    // they're not already admin, promote them. Promote-only — never demotes.
    // Swallows RPC failures so /auth/me keeps working if mainnet is flaky.
    try {
      const { syncRootAdminIfNeeded } = await import('../lib/rootAdminSync');
      member = await syncRootAdminIfNeeded(storage, member);
    } catch (rootAdminError) {
      logger.warn('Root admin sync failed (non-fatal)', {
        memberId: member.id,
        error: rootAdminError instanceof Error ? rootAdminError.message : String(rootAdminError),
      });
    }

    // Calculate stats if member exists
    let totalPoints = 0;
    let pulseStreak = 0;

    try {
      totalPoints = await storage.calculateTotalPoints(member.id);
      // Note: pulseService would need to be imported for streak calculation
      // pulseStreak = await pulseService.calculateMemberStreak(member.id);
    } catch (statsError) {
      logger.warn('Failed to calculate member stats', {
        memberId: member.id,
        error: statsError instanceof Error ? statsError.message : String(statsError),
      });
    }

    // Fetch IPE balance from backend cache (passport wallet only)
    const balanceData = member.walletAddress
      ? await fetchBalance(member.walletAddress)
      : null;
    const ipeBalance = balanceData?.balance || '0';
    const ipeBalanceRaw = balanceData?.balanceRaw || '0';

    res.json({
      isMember: true,
      memberId: member.id,  // Expose memberId at top level for easy access
      status: member.status,
      member: {
        ...member,
        totalPoints,
        pulseStreak,
        ipeBalance,
        ipeBalanceRaw,
      },
      privyUser: {
        id: req.privyUser.id,
        email: req.privyUser.email,
        wallet: req.privyUser.wallet,
      },
    });
  } catch (error) {
    logger.error('Error in /me', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ error: 'Failed to fetch user data' });
  }
});

/**
 * POST /api/v2/auth/logout
 * Clear any server-side session data
 */
router.post('/auth/logout', (req: Request, res: Response) => {
  // Privy handles token invalidation on the client side
  // This endpoint is for any server-side cleanup if needed
  res.json({ success: true });
});

/**
 * POST /api/v2/auth/request-email-verification
 * Request email verification using memberId (Privy flow)
 */
router.post('/auth/request-email-verification', privyAuthMiddleware, async (req: PrivyAuthRequest, res: Response) => {
  try {
    if (!req.privyUser || !req.member) {
      return res.status(401).json({ error: 'Not authenticated or member not found' });
    }

    const { email } = req.body;
    const memberId = req.member.id;

    if (!email) {
      return res.status(400).json({ error: 'Email is required' });
    }

    // Import email utilities dynamically to avoid circular dependencies
    const { generateVerificationCode, sendVerificationEmail, canSendEmails, getEmailConfig } = await import('../lib/email');
    const { getCurrentUTC } = await import('@shared/pulseUtils');

    // Check if email system can send emails
    if (!canSendEmails()) {
      const config = getEmailConfig();
      logger.error('Email system not configured', { config });
      return res.status(500).json({
        error: 'Email system not configured',
        details: config.testMode
          ? 'Test mode is enabled but not working properly'
          : 'RESEND_API_KEY is missing or invalid'
      });
    }

    // Generate verification code
    const code = generateVerificationCode();

    // Enhanced logging for test mode
    const emailConfig = getEmailConfig();
    if (emailConfig.testMode) {
      logger.info('Email verification code (TEST MODE)', {
        email,
        code,
        memberId,
      });
      logger.info('');
      logger.info('=====================================');
      logger.info(`📧 EMAIL VERIFICATION CODE (TEST MODE)`);
      logger.info(`📧 Email: ${email}`);
      logger.info(`📧 Code: ${code}`);
      logger.info(`📧 Copy this code: ${code}`);
      logger.info('=====================================');
      logger.info('');
    }

    await storage.createEmailVerification({
      memberId,
      farcasterFid: req.member.farcasterFid || 0, // Legacy field, use 0 if no FID
      email,
      verificationCode: code,
      expiresAt: new Date(getCurrentUTC().getTime() + TIMING.EMAIL_CODE_EXPIRY_MINUTES * 60 * 1000),
    });

    // Send verification email
    const emailSent = await sendVerificationEmail(email, code);

    if (!emailSent) {
      const config = getEmailConfig();
      logger.error('Failed to send verification email', { config });
      return res.status(500).json({
        error: 'Failed to send verification email',
        details: config.testMode
          ? 'Test mode enabled - check server logs for email content'
          : 'Email service error - check API key and configuration'
      });
    }

    const config = getEmailConfig();
    res.json({
      success: true,
      memberId,
      message: config.testMode
        ? 'Verification code generated (test mode - check server logs)'
        : 'Verification code sent to your email'
    });
  } catch (error) {
    logger.error('Request email verification error', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ error: 'Failed to request email verification' });
  }
});

/**
 * POST /api/v2/auth/verify-email
 * Verify email code using memberId (Privy flow)
 */
router.post('/auth/verify-email', privyAuthMiddleware, async (req: PrivyAuthRequest, res: Response) => {
  try {
    if (!req.privyUser || !req.member) {
      return res.status(401).json({ error: 'Not authenticated or member not found' });
    }

    const { code } = req.body;
    const memberId = req.member.id;

    if (!code) {
      return res.status(400).json({ error: 'Verification code is required' });
    }

    // Import timezone utility
    const { getCurrentUTC } = await import('@shared/pulseUtils');

    const verification = await storage.getEmailVerification(memberId, code);
    if (!verification) {
      return res.status(400).json({ error: 'Invalid verification code' });
    }

    if (verification.expiresAt < getCurrentUTC()) {
      return res.status(400).json({ error: 'Verification code expired' });
    }

    // Mark email as verified
    await storage.markEmailVerified(memberId);

    // Update member email and emailVerified flag (status stays as pending_id_verification)
    const updatedMember = await storage.updateMember(memberId, {
      email: verification.email,
      emailVerified: true,
    });

    res.json({
      success: true,
      memberId,
      message: 'Email verified successfully',
      member: updatedMember,
    });
  } catch (error) {
    logger.error('Verify email error', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ error: 'Failed to verify email' });
  }
});

/**
 * GET /api/v2/members/:memberId
 * Get member by ID (replaces /api/members/check/:farcasterFid)
 */
router.get('/members/:memberId', privyAuthMiddleware, async (req: PrivyAuthRequest, res: Response) => {
  try {
    const memberId = parseIntParam(req, 'memberId');

    const member = await storage.getMember(memberId);
    if (!member) {
      return res.status(404).json({ error: 'Member not found' });
    }

    // Calculate stats
    let totalPoints = 0;
    try {
      totalPoints = await storage.calculateTotalPoints(memberId);
    } catch (statsError) {
      logger.warn('Failed to calculate member stats', {
        memberId,
        error: statsError instanceof Error ? statsError.message : String(statsError),
      });
    }

    res.json({
      member: {
        ...member,
        totalPoints,
        pulseStreak: 0,
      },
    });
  } catch (err) {
    handleServiceError(err, res, 'Failed to get member');
  }
});

/**
 * POST /api/v2/auth/application/submit
 * Submit membership application using memberId (Privy flow)
 */
router.post('/auth/application/submit', privyAuthMiddleware, async (req: PrivyAuthRequest, res: Response) => {
  try {
    if (!req.privyUser || !req.member) {
      return res.status(401).json({ error: 'Not authenticated or member not found' });
    }

    const { ipeUsername, displayName, profileImageUrl, bio, twitter, linkedin, instagram, profileTags } = req.body;
    const memberId = req.member.id;

    if (!ipeUsername) {
      return res.status(400).json({ error: 'Username is required' });
    }

    if (!req.member.walletAddress) {
      return res.status(400).json({ error: 'Passport wallet must be set before submitting an application' });
    }

    // Atomic check-and-update to prevent race conditions on username.
    // Wallet was pinned in the wallet step — do not re-set it here, so a
    // later-connected external wallet can't clobber the member's choice.
    const updatedMember = await storage.submitApplicationAtomic(memberId, {
      ipeUsername,
      displayName,
      profileImageUrl,
      bio,
      twitter,
      linkedin,
      instagram,
      profileTags,
      status: 'pending_application_review',
    });

    logger.info('Application submitted', {
      memberId,
      ipeUsername,
    });

    // Awaited because Vercel can suspend the instance as soon as the response is sent
    await notifyAdminsOfApplication(updatedMember).catch((err) => {
      logger.error('Failed to notify admins of new application', {
        memberId,
        error: err instanceof Error ? err.message : String(err),
      });
    });

    res.json({
      success: true,
      memberId,
      message: 'Application submitted successfully',
      member: updatedMember,
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'USERNAME_TAKEN') {
      return res.status(400).json({ error: 'Username is already taken' });
    }
    logger.error('Application submit error', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ error: 'Failed to submit application' });
  }
});

/**
 * PATCH /api/v2/members/:memberId/profile
 * Update member profile using memberId
 */
router.patch('/members/:memberId/profile', privyAuthMiddleware, async (req: PrivyAuthRequest, res: Response) => {
  try {
    if (!req.privyUser || !req.member) {
      return res.status(401).json({ error: 'Not authenticated or member not found' });
    }

    const memberId = parseIntParam(req, 'memberId');

    // Ensure user can only update their own profile
    if (req.member.id !== memberId) {
      return res.status(403).json({ error: 'Cannot update another user profile' });
    }

    const { z } = await import('zod');
    const {
      secureDisplayNameSchema,
      secureProfileImageUrlSchema,
      secureBioSchema,
      secureSocialHandleSchema,
      secureProfileTagsSchema,
    } = await import('@shared/schema');

    const profileUpdateSchema = z.object({
      displayName: secureDisplayNameSchema.optional(),
      profileImageUrl: secureProfileImageUrlSchema,
      bio: secureBioSchema,
      twitter: secureSocialHandleSchema,
      linkedin: secureSocialHandleSchema,
      instagram: secureSocialHandleSchema,
      profileTags: secureProfileTagsSchema,
    }).partial();

    const parsed = profileUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      logger.warn('Profile update validation failed', {
        memberId,
        fields: Object.keys(req.body || {}),
        issues: parsed.error.issues.map(i => ({ path: i.path, message: i.message })),
      });
      return res.status(400).json({
        error: 'Invalid profile data',
        details: parsed.error.flatten(),
      });
    }

    const updatedMember = await storage.updateMember(memberId, parsed.data);

    logger.info('Profile updated', { memberId });

    res.json({
      success: true,
      memberId,
      member: updatedMember,
    });
  } catch (error) {
    logger.error('Profile update error', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ error: 'Failed to update profile' });
  }
});

/**
 * POST /api/v2/auth/passport/verify
 * Verify passport/ENS ownership using memberId (Privy flow)
 */
router.post('/auth/passport/verify', privyAuthMiddleware, async (req: PrivyAuthRequest, res: Response) => {
  try {
    if (!req.privyUser || !req.member) {
      return res.status(401).json({ error: 'Not authenticated or member not found' });
    }

    const { ensName, walletAddress, message, signature } = req.body;
    const memberId = req.member.id;

    if (!ensName || !walletAddress || !message || !signature) {
      return res.status(400).json({ error: 'Missing required fields: ensName, walletAddress, message, signature' });
    }

    const normalizedWallet = walletAddress.toLowerCase();

    // 1. Verify the signature proves the signer controls walletAddress
    const { verifyMessage } = await import('viem');
    const isValid = await verifyMessage({
      address: walletAddress as `0x${string}`,
      message,
      signature: signature as `0x${string}`,
    });
    if (!isValid) {
      return res.status(400).json({ error: 'Invalid signature' });
    }

    // 2. Ownership: the wallet must be free or already linked to this member.
    //    Prevents signing with a wallet that belongs to someone else to hijack
    //    their passport.
    const existingWallet = await storage.getMemberWalletByAddress(normalizedWallet);
    if (existingWallet && existingWallet.memberId !== memberId) {
      return res.status(409).json({
        error: 'This wallet is already linked to another member account',
      });
    }

    // 3. On-chain check: the wallet must actually own the claimed ENS name.
    //    Reads NameWrapper.ownerOf directly — deterministic and not subject to
    //    subgraph indexing lag that the enumeration step may have.
    const { getEnsSubdomainService } = await import('../lib/ensSubdomainService');
    const ensService = getEnsSubdomainService();
    const ownsName = await ensService.verifyOnchainOwnership(ensName, normalizedWallet);
    if (!ownsName) {
      return res.status(400).json({
        error: 'This wallet does not own the claimed ENS name on-chain',
      });
    }

    // 4. Uniqueness: the ENS passport must not already be claimed by another member.
    const passportOwner = await storage.getMemberByIpePassport(ensName);
    if (passportOwner && passportOwner.id !== memberId) {
      return res.status(409).json({
        error: 'This passport is already assigned to another member',
      });
    }

    // 5. Link the wallet to this member (atomic, idempotent) so the member row
    //    reflects ownership going forward.
    let updatedMember = await storage.updateMemberWalletAtomic(memberId, normalizedWallet);

    // 6. Record the passport + activate
    updatedMember = await storage.updateMember(memberId, {
      ipePassport: ensName,
      passportVerified: true,
      status: 'active_member',
    });

    logger.info('Passport verified via signature', {
      memberId,
      ensName,
      walletAddress: normalizedWallet,
    });

    res.json({
      success: true,
      memberId,
      message: 'Passport verified successfully',
      member: updatedMember,
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'WALLET_ALREADY_LINKED') {
      return res.status(409).json({ error: 'This wallet is already linked to another member account' });
    }
    logger.error('Passport verify error', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ error: 'Failed to verify passport' });
  }
});

/**
 * PATCH /api/v2/members/:memberId/wallet
 * Update member's wallet address
 */
router.patch('/members/:memberId/wallet', privyAuthMiddleware, async (req: PrivyAuthRequest, res: Response) => {
  try {
    if (!req.privyUser || !req.member) {
      return res.status(401).json({ error: 'Not authenticated or member not found' });
    }

    const memberId = parseIntParam(req, 'memberId');

    // Ensure user can only update their own wallet
    if (req.member.id !== memberId) {
      return res.status(403).json({ error: 'Cannot update another user wallet' });
    }

    const { walletAddress } = req.body;

    if (!walletAddress || !walletAddress.match(/^0x[a-fA-F0-9]{40}$/)) {
      return res.status(400).json({ error: 'Invalid wallet address format' });
    }

    // Atomic check-and-update to prevent race conditions
    const updatedMember = await storage.updateMemberWalletAtomic(memberId, walletAddress);

    logger.info('Wallet address updated', { memberId, walletAddress });

    res.json({
      success: true,
      memberId,
      member: updatedMember,
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'WALLET_ALREADY_LINKED') {
      return res.status(409).json({ error: 'This wallet is already linked to another account' });
    }
    logger.error('Wallet update error', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ error: 'Failed to update wallet address' });
  }
});

/**
 * GET /api/v2/members/:memberId/wallets
 * Get all wallets linked to a member
 */
router.get('/members/:memberId/wallets', privyAuthMiddleware, async (req: PrivyAuthRequest, res: Response) => {
  try {
    if (!req.privyUser || !req.member) {
      return res.status(401).json({ error: 'Not authenticated or member not found' });
    }

    const memberId = parseIntParam(req, 'memberId');

    // Only own wallets or admin
    if (req.member.id !== memberId && req.member.memberType !== 'admin') {
      return res.status(403).json({ error: 'Cannot view another user wallets' });
    }

    const wallets = await storage.getMemberWallets(memberId);
    res.json({ wallets });
  } catch (error) {
    logger.error('Get member wallets error', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ error: 'Failed to get wallets' });
  }
});

/**
 * POST /api/v2/members/:memberId/wallets
 * Link a new wallet to the member. Returns 409 if wallet is already linked to another account.
 */
router.post('/members/:memberId/wallets', privyAuthMiddleware, async (req: PrivyAuthRequest, res: Response) => {
  try {
    if (!req.privyUser || !req.member) {
      return res.status(401).json({ error: 'Not authenticated or member not found' });
    }

    const memberId = parseIntParam(req, 'memberId');

    if (req.member.id !== memberId) {
      return res.status(403).json({ error: 'Cannot link wallets to another user' });
    }

    const { walletAddress, walletType, label } = req.body;

    if (!walletAddress || !walletAddress.match(/^0x[a-fA-F0-9]{40}$/)) {
      return res.status(400).json({ error: 'Invalid wallet address format' });
    }

    if (!walletType || !['external', 'privy_embedded'].includes(walletType)) {
      return res.status(400).json({ error: 'Invalid wallet type' });
    }

    const wallet = await storage.linkMemberWallet({
      memberId,
      walletAddress,
      walletType,
      label: label || undefined,
    });

    logger.info('Wallet linked', { memberId, walletAddress: walletAddress.toLowerCase(), walletType });

    res.json({ success: true, wallet });
  } catch (error) {
    if (error instanceof Error && error.message === 'WALLET_ALREADY_LINKED') {
      return res.status(409).json({ error: 'This wallet is already linked to another account' });
    }
    logger.error('Link wallet error', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ error: 'Failed to link wallet' });
  }
});

/**
 * DELETE /api/v2/members/:memberId/wallets/:walletAddress
 * Unlink a wallet from the member. Cannot unlink the passport wallet.
 */
router.delete('/members/:memberId/wallets/:walletAddress', privyAuthMiddleware, async (req: PrivyAuthRequest, res: Response) => {
  try {
    if (!req.privyUser || !req.member) {
      return res.status(401).json({ error: 'Not authenticated or member not found' });
    }

    const memberId = parseIntParam(req, 'memberId');

    if (req.member.id !== memberId) {
      return res.status(403).json({ error: 'Cannot unlink wallets from another user' });
    }

    const { walletAddress } = req.params;

    if (!walletAddress || !walletAddress.match(/^0x[a-fA-F0-9]{40}$/i)) {
      return res.status(400).json({ error: 'Invalid wallet address format' });
    }

    // Prevent unlinking the passport wallet
    if (req.member.walletAddress && req.member.walletAddress.toLowerCase() === walletAddress.toLowerCase()) {
      return res.status(400).json({ error: 'Cannot unlink your passport wallet. Change your passport wallet first.' });
    }

    const deleted = await storage.unlinkMemberWallet(memberId, walletAddress);
    if (!deleted) {
      return res.status(404).json({ error: 'Wallet not found in your linked wallets' });
    }

    logger.info('Wallet unlinked', { memberId, walletAddress: walletAddress.toLowerCase() });

    res.json({ success: true });
  } catch (err) {
    if (err instanceof Error && err.message === 'CANNOT_UNLINK_PASSPORT_WALLET') {
      return res.status(400).json({ error: 'Cannot unlink your passport wallet' });
    }
    handleServiceError(err, res, 'Failed to unlink wallet');
  }
});

/**
 * POST /api/v2/farcaster/create-signer
 * Create a Farcaster signer for member (optional integration)
 */
router.post('/farcaster/create-signer', privyAuthMiddleware, async (req: PrivyAuthRequest, res: Response) => {
  try {
    if (!req.privyUser || !req.member) {
      return res.status(401).json({ error: 'Not authenticated or member not found' });
    }

    const memberId = req.member.id;

    // Import signer creation utilities
    const { getSignedKey } = await import('../lib/getSignedKey');

    // Create signer for the member
    const signerData = await getSignedKey(true); // true = sponsored

    logger.info('Farcaster signer created for member', {
      memberId,
      signerUuid: signerData.signer_uuid,
    });

    res.json({
      success: true,
      signer_uuid: signerData.signer_uuid,
      public_key: signerData.public_key,
      deep_link_url: signerData.deep_link_url,
      status: signerData.status,
    });
  } catch (error) {
    logger.error('Create Farcaster signer error', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ error: 'Failed to create Farcaster signer' });
  }
});

/**
 * GET /api/v2/community/members
 * Get all active community members with stats (Privy auth)
 */
router.get('/community/members', privyAuthMiddleware, async (req: PrivyAuthRequest, res: Response) => {
  try {
    if (!req.privyUser) {
      return res.status(401).json({ error: 'Not authenticated' });
    }

    logger.debug('GET_COMMUNITY_MEMBERS (Privy) - Request from member', {
      memberId: req.member?.id,
      privyId: req.privyUser.id,
    });

    const members = await storage.getActiveMembersWithStats(pulseService);
    logger.debug('Retrieved members count', { count: members.length });

    const enrichedMembers = await enrichBulkMembers(members);

    res.json({ members: enrichedMembers });
  } catch (error) {
    logger.error('Get community members error', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ error: 'Failed to fetch community members' });
  }
});

/**
 * GET /api/v2/community/members/:memberId
 * Get single community member details (Privy auth)
 */
router.get('/community/members/:memberId', privyAuthMiddleware, async (req: PrivyAuthRequest, res: Response) => {
  try {
    if (!req.privyUser) {
      return res.status(401).json({ error: 'Not authenticated' });
    }

    const memberId = parseIntParam(req, 'memberId');

    const member = await storage.getMember(memberId);
    if (!member) {
      return res.status(404).json({ error: 'Member not found' });
    }

    const totalPoints = await storage.calculateTotalPoints(memberId);
    const pulseStreak = await pulseService.calculateMemberStreak(memberId);

    const enrichedMember = await enrichSingleMember(member, { totalPoints, pulseStreak });

    res.json({ member: enrichedMember });
  } catch (err) {
    handleServiceError(err, res, 'Failed to fetch member details');
  }
});

export default router;
