import express from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { requireParentRole } from '../middleware/rbac.js';
import {
  createCalendarEvent,
  createSwapRequest,
  deleteCalendarEvent,
  getCalendarSnapshot,
  respondToSwapRequest,
  updateCalendarEvent
} from '../services/calendar.js';
import {
  createCustodyException,
  proposeCustodySchedule,
  respondToCustodyException,
  respondToCustodySchedule,
  updateCustodySlotHandover
} from '../services/custodySchedule.js';
import { optionalEntityIdSchema, parseEntityId } from '../utils/ids.js';

/** Any string `new Date()` can parse into a real instant; rejects 'abc', '' etc. */
const validDateString = z
  .string()
  .refine((value) => value.trim() !== '' && !Number.isNaN(new Date(value).getTime()), {
    message: 'invalid_date'
  });

/** Child accounts must not see parents' free-text reasons / notes (swaps, exceptions). */
function redactSnapshotForChild(snapshot) {
  return {
    ...snapshot,
    swapRequests: (snapshot.swapRequests ?? []).map((swap) => ({
      ...swap,
      reason: null,
      responseNote: null
    })),
    custodyExceptions: (snapshot.custodyExceptions ?? []).map((exception) => ({
      ...exception,
      reason: null,
      responseNote: null
    }))
  };
}

const router = express.Router();

const weekPatternSchema = z
  .object({
    monday: z.enum(['parentA', 'parentB']),
    tuesday: z.enum(['parentA', 'parentB']),
    wednesday: z.enum(['parentA', 'parentB']),
    thursday: z.enum(['parentA', 'parentB']),
    friday: z.enum(['parentA', 'parentB']),
    saturday: z.enum(['parentA', 'parentB']),
    sunday: z.enum(['parentA', 'parentB']),
    _weekInterval: z.number().int().min(1).max(52).optional()
  })
  .passthrough();

const calendarEventBodySchema = z
  .object({
    title: z.string().min(1).max(200),
    description: z.string().max(2000).nullable().optional(),
    startDate: z.string().datetime(),
    endDate: z.string().datetime().nullable().optional(),
    type: z.enum(['school', 'medical', 'activity', 'handover', 'holiday', 'other']),
    childId: optionalEntityIdSchema,
    location: z.string().max(500).nullable().optional()
  })
  .refine(
    (data) => !data.endDate || new Date(data.endDate) >= new Date(data.startDate),
    { message: 'endDate must not be before startDate', path: ['endDate'] }
  );

function zodErrorResponse(res, error) {
  const message =
    error?.issues?.[0]?.message ??
    (typeof error?.message === 'string' ? error.message : undefined);
  return res.status(400).json({
    error: 'invalid_request',
    ...(message ? { message } : {})
  });
}

router.use(requireAuth);

router.get('/', async (req, res, next) => {
  try {
    const snapshot = await getCalendarSnapshot(req.user.workspaceId);
    return res.json(
      req.user.role === 'child' ? redactSnapshotForChild(snapshot) : snapshot
    );
  } catch (error) {
    return next(error);
  }
});

router.post('/schedules', requireParentRole, async (req, res, next) => {
  try {
    const schema = z.object({
      patternType: z.enum(['weekAlternating', 'everyOtherWeekend', 'customWeek']),
      startDate: validDateString,
      endDate: validDateString.nullable().optional(),
      weekA: weekPatternSchema.optional(),
      weekB: weekPatternSchema.optional(),
      weekInterval: z.number().int().min(1).max(52).optional(),
      handoverTime: z.string().max(20).nullable().optional(),
      handoverLocation: z.string().max(500).nullable().optional()
    });
    const data = schema.parse(req.body);

    const schedule = await proposeCustodySchedule({
      workspaceId: req.user.workspaceId,
      proposer: req.user,
      ...data
    });

    return res.status(201).json(schedule);
  } catch (error) {
    if (error?.code === 'schedule_not_allowed') {
      return res.status(403).json({ error: 'schedule_not_allowed' });
    }
    if (error?.code === 'invalid_date_range') {
      return res.status(400).json({ error: 'invalid_date_range' });
    }
    if (error?.name === 'ZodError' || error?.code === 'invalid_id') {
      return res.status(400).json({ error: 'invalid_request' });
    }
    return next(error);
  }
});

router.post('/schedules/:scheduleId/respond', requireParentRole, async (req, res, next) => {
  try {
    const schema = z.object({
      approve: z.boolean(),
      responseNote: z.string().max(1000).nullable().optional()
    });
    const data = schema.parse(req.body);
    const scheduleId = parseEntityId(req.params.scheduleId, 'scheduleId');

    const schedule = await respondToCustodySchedule({
      workspaceId: req.user.workspaceId,
      scheduleId,
      responder: req.user,
      approve: data.approve,
      responseNote: data.responseNote
    });

    if (!schedule) {
      return res.status(404).json({ error: 'schedule_not_found' });
    }

    return res.json(schedule);
  } catch (error) {
    if (error?.code === 'schedule_not_allowed') {
      return res.status(403).json({ error: 'schedule_not_allowed' });
    }
    if (error?.code === 'schedule_not_pending') {
      return res.status(409).json({ error: 'schedule_not_pending' });
    }
    if (error?.name === 'ZodError' || error?.code === 'invalid_id') {
      return res.status(400).json({ error: 'invalid_request' });
    }
    return next(error);
  }
});

router.post('/exceptions', requireParentRole, async (req, res, next) => {
  try {
    const schema = z.object({
      fromDate: validDateString,
      toDate: validDateString.optional(),
      custodian: z.enum(['parentA', 'parentB']),
      exceptionType: z.enum(['singleDay', 'range', 'holiday']).optional(),
      reason: z.string().max(1000).nullable().optional()
    });
    const data = schema.parse(req.body);

    const exception = await createCustodyException({
      workspaceId: req.user.workspaceId,
      requester: req.user,
      fromDate: data.fromDate,
      toDate: data.toDate ?? data.fromDate,
      custodian: data.custodian,
      exceptionType: data.exceptionType,
      reason: data.reason
    });

    return res.status(201).json(exception);
  } catch (error) {
    if (error?.code === 'exception_not_allowed') {
      return res.status(403).json({ error: 'exception_not_allowed' });
    }
    if (error?.code === 'schedule_not_active') {
      return res.status(409).json({ error: 'schedule_not_active' });
    }
    if (error?.code === 'invalid_date_range') {
      return res.status(400).json({ error: 'invalid_date_range' });
    }
    if (error?.name === 'ZodError' || error?.code === 'invalid_id') {
      return res.status(400).json({ error: 'invalid_request' });
    }
    return next(error);
  }
});

router.post('/exceptions/:exceptionId/respond', requireParentRole, async (req, res, next) => {
  try {
    const schema = z.object({
      approve: z.boolean(),
      responseNote: z.string().max(1000).nullable().optional()
    });
    const data = schema.parse(req.body);
    const exceptionId = parseEntityId(req.params.exceptionId, 'exceptionId');

    const exception = await respondToCustodyException({
      workspaceId: req.user.workspaceId,
      exceptionId,
      responder: req.user,
      approve: data.approve,
      responseNote: data.responseNote
    });

    if (!exception) {
      return res.status(404).json({ error: 'exception_not_found' });
    }

    return res.json(exception);
  } catch (error) {
    if (error?.code === 'exception_not_allowed') {
      return res.status(403).json({ error: 'exception_not_allowed' });
    }
    if (error?.code === 'exception_not_pending') {
      return res.status(409).json({ error: 'exception_not_pending' });
    }
    if (error?.code === 'invalid_date_range') {
      return res.status(400).json({ error: 'invalid_date_range' });
    }
    if (error?.name === 'ZodError' || error?.code === 'invalid_id') {
      return res.status(400).json({ error: 'invalid_request' });
    }
    return next(error);
  }
});

router.patch('/slots/:slotId', requireParentRole, async (req, res, next) => {
  try {
    const schema = z.object({
      handoverTime: z.string().max(20).nullable().optional(),
      handoverLocation: z.string().max(500).nullable().optional()
    });
    const data = schema.parse(req.body);
    const slotId = parseEntityId(req.params.slotId, 'slotId');

    const slot = await updateCustodySlotHandover({
      workspaceId: req.user.workspaceId,
      slotId,
      handoverTime: data.handoverTime,
      handoverLocation: data.handoverLocation,
      user: req.user
    });

    if (!slot) {
      return res.status(404).json({ error: 'slot_not_found' });
    }

    return res.json(slot);
  } catch (error) {
    if (error?.code === 'slot_not_allowed') {
      return res.status(403).json({ error: 'slot_not_allowed' });
    }
    if (error?.code === 'schedule_locked') {
      return res.status(409).json({ error: 'schedule_locked' });
    }
    if (error?.name === 'ZodError' || error?.code === 'invalid_id') {
      return res.status(400).json({ error: 'invalid_request' });
    }
    return next(error);
  }
});

router.post('/events', requireParentRole, async (req, res, next) => {
  try {
    const data = calendarEventBodySchema.parse(req.body);

    const event = await createCalendarEvent({
      workspaceId: req.user.workspaceId,
      createdBy: req.user,
      ...data
    });

    return res.status(201).json(event);
  } catch (error) {
    if (error?.code === 'child_not_found') {
      return res.status(400).json({ error: 'child_not_found' });
    }
    if (error?.name === 'ZodError' || error?.code === 'invalid_id') {
      return zodErrorResponse(res, error);
    }
    return next(error);
  }
});

router.patch('/events/:eventId', requireParentRole, async (req, res, next) => {
  try {
    const data = calendarEventBodySchema.parse(req.body);
    const eventId = parseEntityId(req.params.eventId, 'eventId');

    const event = await updateCalendarEvent({
      workspaceId: req.user.workspaceId,
      eventId,
      requester: req.user,
      ...data
    });

    return res.json(event);
  } catch (error) {
    if (error?.code === 'event_not_found') {
      return res.status(404).json({ error: 'event_not_found' });
    }
    if (error?.code === 'forbidden') {
      return res.status(403).json({ error: 'forbidden' });
    }
    if (error?.code === 'child_not_found') {
      return res.status(400).json({ error: 'child_not_found' });
    }
    if (error?.name === 'ZodError' || error?.code === 'invalid_id') {
      return zodErrorResponse(res, error);
    }
    return next(error);
  }
});

router.delete('/events/:eventId', requireParentRole, async (req, res, next) => {
  try {
    const eventId = parseEntityId(req.params.eventId, 'eventId');
    const event = await deleteCalendarEvent({
      workspaceId: req.user.workspaceId,
      eventId,
      requester: req.user
    });
    return res.status(200).json(event);
  } catch (error) {
    if (error?.code === 'event_not_found') {
      return res.status(404).json({ error: 'event_not_found' });
    }
    if (error?.code === 'forbidden') {
      return res.status(403).json({ error: 'forbidden' });
    }
    if (error?.code === 'invalid_id') {
      return res.status(400).json({ error: 'invalid_request' });
    }
    return next(error);
  }
});

router.post('/swaps', requireParentRole, async (req, res, next) => {
  try {
    const schema = z.object({
      originalDate: z.string().datetime(),
      proposedDate: z.string().datetime(),
      reason: z.string().max(1000).nullable().optional()
    });
    const data = schema.parse(req.body);

    const swap = await createSwapRequest({
      workspaceId: req.user.workspaceId,
      requester: req.user,
      ...data
    });

    return res.status(201).json(swap);
  } catch (error) {
    if (error?.name === 'ZodError' || error?.code === 'invalid_id') {
      return res.status(400).json({ error: 'invalid_request' });
    }
    return next(error);
  }
});

router.post('/swaps/:swapId/respond', requireParentRole, async (req, res, next) => {
  try {
    const schema = z.object({
      status: z.enum(['pending', 'accepted', 'rejected', 'counterProposed']),
      responseNote: z.string().max(1000).nullable().optional()
    });
    const data = schema.parse(req.body);
    const swapId = parseEntityId(req.params.swapId, 'swapId');

    const swap = await respondToSwapRequest({
      workspaceId: req.user.workspaceId,
      swapId,
      status: data.status,
      responseNote: data.responseNote,
      responder: req.user
    });

    if (!swap) {
      return res.status(404).json({ error: 'swap_not_found' });
    }

    return res.json(swap);
  } catch (error) {
    if (error?.code === 'swap_not_allowed') {
      return res.status(403).json({ error: 'swap_not_allowed' });
    }
    if (error?.code === 'swap_not_pending') {
      return res.status(409).json({ error: 'swap_not_pending' });
    }
    if (error?.name === 'ZodError' || error?.code === 'invalid_id') {
      return res.status(400).json({ error: 'invalid_request' });
    }
    return next(error);
  }
});

export default router;
