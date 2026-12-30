import { Router } from 'express';
import { requireAuth, userScope } from '../middleware/auth.js';
import logger from '../config/logger.js';
import { 
  shareLogsByEmail, 
  shareLogsByWhatsApp, 
  generateShareableLink 
} from '../services/emailShareService.js';
import { isEmailDeliveryConfigured, isWhatsAppDeliveryConfigured } from '../services/shareTransports.js';

const router = Router();
router.use(requireAuth);

/**
 * POST /api/share/email
 * Share logs via email
 */
router.post('/email', async (req, res) => {
  try {
    const userId = req.session.user.id;
    const { emailTo, logIds, subject, options } = req.body;
    
    if (!emailTo) {
      return res.status(400).json({ error: 'Email address required', code: 'SHARE_EMAIL_REQUIRED' });
    }
    
    if (!Array.isArray(logIds) || logIds.length === 0) {
      return res.status(400).json({ error: 'Log IDs array required', code: 'SHARE_LOG_IDS_REQUIRED' });
    }
    
    const result = await shareLogsByEmail(userId, emailTo, logIds, subject, {
      ...(options || {}),
      accessScope: userScope(req),
    });
    res.json(result);
    
  } catch (error) {
    logger.error({ event: 'share_email_error', error: error.message });
    res.status(error.statusCode || 500).json({
      error: error.message || 'Failed to share via email',
      code: error.shareCode || 'SHARE_UNEXPECTED_ERROR',
    });
  }
});

/**
 * POST /api/share/whatsapp
 * Share logs via WhatsApp
 */
router.post('/whatsapp', async (req, res) => {
  try {
    const userId = req.session.user.id;
    const { phoneNumber, logIds, message, options } = req.body;
    
    if (!phoneNumber) {
      return res.status(400).json({ error: 'Phone number required', code: 'SHARE_PHONE_REQUIRED' });
    }
    
    if (!Array.isArray(logIds) || logIds.length === 0) {
      return res.status(400).json({ error: 'Log IDs array required', code: 'SHARE_LOG_IDS_REQUIRED' });
    }
    
    const result = await shareLogsByWhatsApp(userId, phoneNumber, logIds, message, {
      ...(options || {}),
      accessScope: userScope(req),
    });
    res.json(result);
    
  } catch (error) {
    logger.error({ event: 'share_whatsapp_error', error: error.message });
    res.status(error.statusCode || 500).json({
      error: error.message || 'Failed to share via WhatsApp',
      code: error.shareCode || 'SHARE_UNEXPECTED_ERROR',
    });
  }
});

/**
 * POST /api/share/link
 * Generate shareable link for logs
 */
router.post('/link', async (req, res) => {
  try {
    const userId = req.session.user.id;
    const { logIds, expiresHours } = req.body;
    
    if (!Array.isArray(logIds) || logIds.length === 0) {
      return res.status(400).json({ error: 'Log IDs array required', code: 'SHARE_LOG_IDS_REQUIRED' });
    }
    
    const baseUrl = `${req.protocol}://${req.get('host')}`;
    const result = await generateShareableLink(userId, logIds, baseUrl, expiresHours);
    res.json(result);
    
  } catch (error) {
    logger.error({ event: 'share_link_error', error: error.message });
    const notFound = /No logs found|access denied/i.test(error.message || '');
    res.status(notFound ? 404 : 500).json({
      error: error.message || 'Failed to generate shareable link',
      code: error.shareCode || (notFound ? 'SHARE_LOGS_NOT_FOUND' : 'SHARE_UNEXPECTED_ERROR'),
    });
  }
});

/**
 * GET /api/share/config
 * Get sharing service configuration status
 */
router.get('/config', async (req, res) => {
  try {
    const config = {
      email: {
        available: isEmailDeliveryConfigured(),
        service: isEmailDeliveryConfigured() ? 'smtp' : 'none',
        composeFallback: true,
      },
      whatsapp: {
        available: isWhatsAppDeliveryConfigured(),
        service: isWhatsAppDeliveryConfigured() ? 'twilio' : 'none',
        composeFallback: true,
      }
    };
    
    res.json(config);
    
  } catch (error) {
    logger.error({ event: 'share_config_error', error: error.message });
    res.status(500).json({ error: 'Failed to get sharing configuration', code: 'SHARE_CONFIGURATION_FAILED' });
  }
});

export default router;
