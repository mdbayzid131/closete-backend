import express from 'express';
import { USER_ROLES } from '../../../enums/user';
import auth from '../../middlewares/auth';
import { authLimiter } from '../../middlewares/rateLimiter';
import { PaymentController } from './payment.controller';

const router = express.Router();

router.post(
  '/connect/onboarding',
  authLimiter,
  auth(USER_ROLES.USER),
  PaymentController.createOnboardingLink,
);
router.post(
  '/mamo/recipient',
  authLimiter,
  auth(USER_ROLES.USER),
  PaymentController.createOnboardingLink,
);
router.get(
  '/connect/status',
  auth(USER_ROLES.USER),
  PaymentController.connectStatus,
);
router.delete(
  '/connect',
  auth(USER_ROLES.USER),
  PaymentController.disconnectAccount,
);
router.post(
  '/mamo/verify/:orderId',
  auth(USER_ROLES.USER),
  PaymentController.verifyMamoOrderPayment,
);
router.get('/mamo/return', PaymentController.mamoReturn);
router.get('/mamo/failure', PaymentController.mamoFailure);

export const PaymentRoutes = router;
