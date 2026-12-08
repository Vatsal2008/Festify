--
-- PostgreSQL database dump
--

\restrict E0Z2pbg1UOMgpUK15TohcUFS65owTvWCdpZiBg7VbcADCDtiEEIhSPu8QhB4cMc

-- Dumped from database version 17.6
-- Dumped by pg_dump version 18.3

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: public; Type: SCHEMA; Schema: -; Owner: pg_database_owner
--

CREATE SCHEMA public;


ALTER SCHEMA public OWNER TO pg_database_owner;

--
-- Name: SCHEMA public; Type: COMMENT; Schema: -; Owner: pg_database_owner
--

COMMENT ON SCHEMA public IS 'standard public schema';


--
-- Name: festify_event_stats(uuid[]); Type: FUNCTION; Schema: public; Owner: postgres
--

CREATE FUNCTION public.festify_event_stats(event_ids uuid[]) RETURNS TABLE(event_id uuid, hype_count bigint, review_count bigint, rating_sum bigint)
    LANGUAGE sql STABLE
    SET search_path TO 'public'
    AS $$
  SELECT e.id,
         (SELECT count(*) FROM public.event_hypes h WHERE h.event_id = e.id),
         (SELECT count(*) FROM public.event_reviews r WHERE r.event_id = e.id),
         (SELECT coalesce(sum(r.rating), 0) FROM public.event_reviews r WHERE r.event_id = e.id)
  FROM unnest(event_ids) AS e(id);
$$;


ALTER FUNCTION public.festify_event_stats(event_ids uuid[]) OWNER TO postgres;

--
-- Name: festify_gate_counts(uuid); Type: FUNCTION; Schema: public; Owner: postgres
--

CREATE FUNCTION public.festify_gate_counts(p_event uuid) RETURNS TABLE(tickets_issued bigint, checked_in bigint)
    LANGUAGE sql STABLE
    SET search_path TO 'public'
    AS $$
  SELECT
    (SELECT count(*) FROM public.tickets t
      WHERE t.event_id = p_event AND t.status IN ('issued', 'scanned')),
    (SELECT count(*) FROM public.ticket_scans s
      JOIN public.tickets t ON t.id = s.ticket_id
      WHERE t.event_id = p_event);
$$;


ALTER FUNCTION public.festify_gate_counts(p_event uuid) OWNER TO postgres;

--
-- Name: festify_org_capability(uuid, text); Type: FUNCTION; Schema: public; Owner: postgres
--

CREATE FUNCTION public.festify_org_capability(org uuid, cap text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.org_member_roles m
    WHERE m.org_group_id = org
      AND m.user_id = auth.uid()
      AND (
        CASE
          WHEN m.role IN ('leader', 'owner') THEN true
          WHEN m.role = 'manager' THEN cap IN ('events.edit', 'sales.view', 'attendees.view', 'checkin.assist', 'scanner.use')
          WHEN m.role = 'staff' THEN cap IN ('attendees.view', 'checkin.assist', 'scanner.use')
          WHEN m.role IN ('ticket_checker', 'security') THEN cap = 'scanner.use'
          ELSE false
        END
      )
  );
$$;


ALTER FUNCTION public.festify_org_capability(org uuid, cap text) OWNER TO postgres;

--
-- Name: festify_tier_sold(uuid[]); Type: FUNCTION; Schema: public; Owner: postgres
--

CREATE FUNCTION public.festify_tier_sold(tier_ids uuid[]) RETURNS TABLE(tier_id uuid, sold bigint)
    LANGUAGE sql STABLE
    SET search_path TO 'public'
    AS $$
  SELECT t.ticket_tier_id, count(*)
  FROM public.tickets t
  WHERE t.ticket_tier_id = ANY (tier_ids)
    AND t.status IN ('issued', 'scanned')
  GROUP BY t.ticket_tier_id;
$$;


ALTER FUNCTION public.festify_tier_sold(tier_ids uuid[]) OWNER TO postgres;

--
-- Name: set_events_derived_timestamps(); Type: FUNCTION; Schema: public; Owner: postgres
--

CREATE FUNCTION public.set_events_derived_timestamps() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.change_request_deadline := NEW.starts_at - interval '4 days';
  NEW.poll_close_by := NEW.starts_at - interval '2 days';
  NEW.edit_lock_at := NEW.starts_at - interval '48 hours';
  NEW.sales_close_at := NEW.starts_at - interval '24 hours';
  RETURN NEW;
END;
$$;


ALTER FUNCTION public.set_events_derived_timestamps() OWNER TO postgres;

SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: admin_escalations; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.admin_escalations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    college_admin_id uuid,
    subject text,
    details text,
    status text DEFAULT 'open'::text,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT admin_escalations_status_check CHECK ((status = ANY (ARRAY['open'::text, 'resolved'::text])))
);


ALTER TABLE public.admin_escalations OWNER TO postgres;

--
-- Name: audit_log; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.audit_log (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    actor_id uuid,
    action_type text,
    target_type text,
    target_id uuid,
    metadata jsonb,
    created_at timestamp with time zone DEFAULT now()
);


ALTER TABLE public.audit_log OWNER TO postgres;

--
-- Name: bulk_purchase_requests; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.bulk_purchase_requests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_id uuid,
    buyer_id uuid,
    requested_qty integer NOT NULL,
    status text DEFAULT 'pending'::text,
    last_reminder_at timestamp with time zone DEFAULT now(),
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT bulk_purchase_requests_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text])))
);


ALTER TABLE public.bulk_purchase_requests OWNER TO postgres;

--
-- Name: college_admin_flags; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.college_admin_flags (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    college_admin_id uuid,
    flagged_by uuid,
    reason text,
    created_at timestamp with time zone DEFAULT now()
);


ALTER TABLE public.college_admin_flags OWNER TO postgres;

--
-- Name: college_admins; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.college_admins (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid,
    college_id uuid,
    added_by uuid,
    status text DEFAULT 'active'::text,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT college_admins_status_check CHECK ((status = ANY (ARRAY['active'::text, 'flagged'::text, 'removed'::text])))
);


ALTER TABLE public.college_admins OWNER TO postgres;

--
-- Name: colleges; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.colleges (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    domain text,
    created_at timestamp with time zone DEFAULT now()
);


ALTER TABLE public.colleges OWNER TO postgres;

--
-- Name: event_archives; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.event_archives (
    event_id uuid NOT NULL,
    org_group_id uuid,
    college_id uuid,
    title text,
    category text,
    starts_at timestamp with time zone,
    ends_at timestamp with time zone,
    tickets_sold integer DEFAULT 0 NOT NULL,
    tickets_checked_in integer DEFAULT 0 NOT NULL,
    orders_paid integer DEFAULT 0 NOT NULL,
    gross_revenue numeric(12,2) DEFAULT 0 NOT NULL,
    tiers jsonb DEFAULT '[]'::jsonb NOT NULL,
    hype_count integer DEFAULT 0 NOT NULL,
    wishlist_count integer DEFAULT 0 NOT NULL,
    waitlist_count integer DEFAULT 0 NOT NULL,
    review_count integer DEFAULT 0 NOT NULL,
    avg_rating numeric(3,2),
    archived_at timestamp with time zone DEFAULT now() NOT NULL
);


ALTER TABLE public.event_archives OWNER TO postgres;

--
-- Name: event_banners; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.event_banners (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_id uuid,
    storage_path text NOT NULL,
    banner_type text NOT NULL,
    uploaded_by uuid,
    status text DEFAULT 'active'::text,
    source text DEFAULT 'uploaded'::text,
    file_size_kb integer,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT event_banners_banner_type_check CHECK ((banner_type = ANY (ARRAY['main'::text, 'ticket'::text, 'event_page'::text, 'ad'::text]))),
    CONSTRAINT event_banners_source_check CHECK ((source = ANY (ARRAY['uploaded'::text, 'ai_generated'::text]))),
    CONSTRAINT event_banners_status_check CHECK ((status = ANY (ARRAY['active'::text, 'removed'::text])))
);


ALTER TABLE public.event_banners OWNER TO postgres;

--
-- Name: event_change_requests; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.event_change_requests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_id uuid,
    poll_id uuid,
    change_details text,
    status text DEFAULT 'pending_super_admin'::text,
    reviewed_by uuid,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT event_change_requests_status_check CHECK ((status = ANY (ARRAY['pending_super_admin'::text, 'approved'::text, 'rejected'::text])))
);


ALTER TABLE public.event_change_requests OWNER TO postgres;

--
-- Name: event_co_hosts; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.event_co_hosts (
    event_id uuid NOT NULL,
    org_group_id uuid NOT NULL,
    is_billing_org boolean DEFAULT false,
    display_split_pct numeric
);


ALTER TABLE public.event_co_hosts OWNER TO postgres;

--
-- Name: event_hypes; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.event_hypes (
    event_id uuid NOT NULL,
    user_id uuid NOT NULL,
    weight numeric DEFAULT 1,
    created_at timestamp with time zone DEFAULT now()
);


ALTER TABLE public.event_hypes OWNER TO postgres;

--
-- Name: event_media; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.event_media (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_id uuid NOT NULL,
    storage_path text,
    kind text DEFAULT 'image'::text NOT NULL,
    placement text DEFAULT 'gallery'::text NOT NULL,
    sort_order integer DEFAULT 0 NOT NULL,
    alt_text text,
    mime_type text,
    file_size_kb integer,
    width integer,
    height integer,
    duration_seconds numeric,
    uploaded_by uuid,
    source text DEFAULT 'uploaded'::text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    external_id text,
    CONSTRAINT event_media_has_source CHECK (((storage_path IS NOT NULL) OR (external_id IS NOT NULL))),
    CONSTRAINT event_media_kind_check CHECK ((kind = ANY (ARRAY['image'::text, 'video'::text, 'youtube'::text]))),
    CONSTRAINT event_media_placement_check CHECK ((placement = ANY (ARRAY['cover'::text, 'gallery'::text, 'hero_video'::text, 'ticket_bg'::text, 'detail_bg'::text]))),
    CONSTRAINT event_media_source_check CHECK ((source = ANY (ARRAY['uploaded'::text, 'ai_generated'::text, 'stock'::text, 'youtube'::text]))),
    CONSTRAINT event_media_status_check CHECK ((status = ANY (ARRAY['active'::text, 'removed'::text])))
);


ALTER TABLE public.event_media OWNER TO postgres;

--
-- Name: event_poll_votes; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.event_poll_votes (
    poll_id uuid NOT NULL,
    user_id uuid NOT NULL,
    vote boolean
);


ALTER TABLE public.event_poll_votes OWNER TO postgres;

--
-- Name: event_polls; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.event_polls (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_id uuid,
    question text,
    closes_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now()
);


ALTER TABLE public.event_polls OWNER TO postgres;

--
-- Name: event_reviews; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.event_reviews (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_id uuid,
    user_id uuid,
    ticket_id uuid,
    rating integer,
    comment text,
    weight numeric DEFAULT 1,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT event_reviews_rating_check CHECK (((rating >= 1) AND (rating <= 5)))
);


ALTER TABLE public.event_reviews OWNER TO postgres;

--
-- Name: event_waitlist; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.event_waitlist (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_id uuid,
    ticket_tier_id uuid,
    user_id uuid,
    quantity_requested integer DEFAULT 1 NOT NULL,
    status text DEFAULT 'waiting'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT event_waitlist_quantity_requested_check CHECK ((quantity_requested > 0)),
    CONSTRAINT event_waitlist_status_check CHECK ((status = ANY (ARRAY['waiting'::text, 'notified'::text, 'converted'::text, 'expired'::text])))
);


ALTER TABLE public.event_waitlist OWNER TO postgres;

--
-- Name: event_wishlist; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.event_wishlist (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid,
    event_id uuid,
    created_at timestamp with time zone DEFAULT now()
);


ALTER TABLE public.event_wishlist OWNER TO postgres;

--
-- Name: events; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    org_group_id uuid,
    college_id uuid,
    title text NOT NULL,
    description text,
    venue text,
    starts_at timestamp with time zone NOT NULL,
    ends_at timestamp with time zone,
    status text DEFAULT 'draft'::text NOT NULL,
    visibility text DEFAULT 'public'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    change_request_deadline timestamp with time zone,
    poll_close_by timestamp with time zone,
    edit_lock_at timestamp with time zone,
    sales_close_at timestamp with time zone,
    offline_mode_enabled boolean DEFAULT true,
    youtube_video_id text,
    youtube_valid boolean,
    ai_prompt_custom text,
    category text DEFAULT 'Cultural'::text NOT NULL,
    capacity integer,
    waitlist_enabled boolean DEFAULT true NOT NULL,
    qr_revealed_at timestamp with time zone,
    gate_opened_at timestamp with time zone,
    expired_at timestamp with time zone,
    purged_at timestamp with time zone,
    retention_hold boolean DEFAULT false NOT NULL,
    retention_hold_reason text,
    CONSTRAINT events_category_check CHECK ((category = ANY (ARRAY['Hackathon'::text, 'Cultural'::text, 'Music'::text, 'Sports'::text, 'Talk'::text, 'Workshop'::text, 'Party'::text, 'Comedy'::text, 'Theatre'::text]))),
    CONSTRAINT events_visibility_check CHECK ((visibility = ANY (ARRAY['public'::text, 'college_only'::text, 'private'::text])))
);


ALTER TABLE public.events OWNER TO postgres;

--
-- Name: COLUMN events.qr_revealed_at; Type: COMMENT; Schema: public; Owner: postgres
--

COMMENT ON COLUMN public.events.qr_revealed_at IS 'When the organizer released QR codes to ticket holders. NULL means holders see a placeholder instead of a scannable code.';


--
-- Name: COLUMN events.gate_opened_at; Type: COMMENT; Schema: public; Owner: postgres
--

COMMENT ON COLUMN public.events.gate_opened_at IS 'When the organizer started admitting attendees. Scans are rejected before this is set.';


--
-- Name: gate_scan_log; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.gate_scan_log (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_id uuid NOT NULL,
    client_scan_id uuid NOT NULL,
    ticket_id uuid,
    day_number integer,
    scanned_at timestamp with time zone NOT NULL,
    received_at timestamp with time zone DEFAULT now() NOT NULL,
    device_id text,
    gate_id text,
    gate_token_id uuid,
    user_id uuid,
    outcome text NOT NULL,
    reason text,
    duplicate_of uuid,
    CONSTRAINT gate_scan_log_outcome_check CHECK ((outcome = ANY (ARRAY['admitted'::text, 'duplicate'::text, 'invalid'::text, 'blocked'::text])))
);


ALTER TABLE public.gate_scan_log OWNER TO postgres;

--
-- Name: gate_tokens; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.gate_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_id uuid NOT NULL,
    token_hash text NOT NULL,
    label text,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    last_used_at timestamp with time zone
);


ALTER TABLE public.gate_tokens OWNER TO postgres;

--
-- Name: notification_preferences; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.notification_preferences (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    type text NOT NULL,
    email_enabled boolean DEFAULT true NOT NULL,
    push_enabled boolean DEFAULT true NOT NULL,
    in_app_enabled boolean DEFAULT true NOT NULL
);


ALTER TABLE public.notification_preferences OWNER TO postgres;

--
-- Name: notifications; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.notifications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    type text NOT NULL,
    title text NOT NULL,
    body text,
    link text,
    channels jsonb DEFAULT '[]'::jsonb NOT NULL,
    read_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now()
);


ALTER TABLE public.notifications OWNER TO postgres;

--
-- Name: orders; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.orders (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_id uuid,
    buyer_id uuid,
    quantity integer DEFAULT 1 NOT NULL,
    total_amount numeric,
    razorpay_order_id text,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    locked_at timestamp with time zone,
    team_name text,
    captain_ticket_id uuid,
    razorpay_payment_id text,
    CONSTRAINT orders_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'paid'::text, 'failed'::text, 'refunded'::text])))
);


ALTER TABLE public.orders OWNER TO postgres;

--
-- Name: org_bans; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.org_bans (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    org_group_id uuid,
    stage text,
    reason text,
    issued_by uuid,
    ends_at timestamp with time zone,
    is_active boolean DEFAULT true,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT org_bans_stage_check CHECK ((stage = ANY (ARRAY['warning'::text, '7d'::text, '30d'::text, 'long'::text])))
);


ALTER TABLE public.org_bans OWNER TO postgres;

--
-- Name: org_contact_blocks; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.org_contact_blocks (
    user_id uuid NOT NULL,
    org_group_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now()
);


ALTER TABLE public.org_contact_blocks OWNER TO postgres;

--
-- Name: org_feedback_requests; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.org_feedback_requests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_id uuid,
    org_group_id uuid,
    prime_user_id uuid,
    message text,
    created_at timestamp with time zone DEFAULT now()
);


ALTER TABLE public.org_feedback_requests OWNER TO postgres;

--
-- Name: org_flags; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.org_flags (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    org_group_id uuid,
    flagged_by uuid,
    reason text,
    status text DEFAULT 'open'::text,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT org_flags_status_check CHECK ((status = ANY (ARRAY['open'::text, 'reviewed'::text])))
);


ALTER TABLE public.org_flags OWNER TO postgres;

--
-- Name: org_follows; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.org_follows (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid,
    org_group_id uuid,
    created_at timestamp with time zone DEFAULT now()
);


ALTER TABLE public.org_follows OWNER TO postgres;

--
-- Name: org_groups; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.org_groups (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    college_id uuid,
    is_college_committee boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    trust_tier text DEFAULT 'new'::text,
    successful_event_count integer DEFAULT 0,
    recent_failed_event_count integer DEFAULT 0,
    score integer DEFAULT 0,
    CONSTRAINT org_groups_trust_tier_check CHECK ((trust_tier = ANY (ARRAY['new'::text, 'verified'::text, 'trusted'::text])))
);


ALTER TABLE public.org_groups OWNER TO postgres;

--
-- Name: org_member_roles; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.org_member_roles (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    org_group_id uuid,
    user_id uuid,
    role text,
    permissions jsonb DEFAULT '{}'::jsonb,
    granted_by uuid,
    CONSTRAINT org_member_roles_role_check CHECK ((role = ANY (ARRAY['leader'::text, 'manager'::text, 'ticket_checker'::text, 'owner'::text, 'staff'::text, 'security'::text])))
);


ALTER TABLE public.org_member_roles OWNER TO postgres;

--
-- Name: org_payouts; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.org_payouts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    org_group_id uuid,
    order_id uuid,
    gross_amount numeric NOT NULL,
    platform_fee numeric NOT NULL,
    net_amount numeric NOT NULL,
    status text DEFAULT 'simulated'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT org_payouts_status_check CHECK ((status = ANY (ARRAY['simulated'::text, 'transferred'::text])))
);


ALTER TABLE public.org_payouts OWNER TO postgres;

--
-- Name: organizer_applications; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.organizer_applications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    applicant_id uuid,
    college_id uuid,
    routed_to text,
    status text DEFAULT 'pending'::text,
    reviewed_by uuid,
    reviewed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT organizer_applications_routed_to_check CHECK ((routed_to = ANY (ARRAY['college_admin'::text, 'super_admin'::text]))),
    CONSTRAINT organizer_applications_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text])))
);


ALTER TABLE public.organizer_applications OWNER TO postgres;

--
-- Name: prime_passes; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.prime_passes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    plan text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    amount integer NOT NULL,
    starts_at timestamp with time zone,
    expires_at timestamp with time zone,
    razorpay_order_id text,
    razorpay_payment_id text,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT prime_passes_plan_check CHECK ((plan = ANY (ARRAY['monthly'::text, 'annual'::text]))),
    CONSTRAINT prime_passes_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'active'::text, 'expired'::text, 'cancelled'::text])))
);


ALTER TABLE public.prime_passes OWNER TO postgres;

--
-- Name: score_events; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.score_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    org_group_id uuid,
    event_id uuid,
    points integer,
    reason text,
    created_at timestamp with time zone DEFAULT now()
);


ALTER TABLE public.score_events OWNER TO postgres;

--
-- Name: scoring_config; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.scoring_config (
    key text NOT NULL,
    value jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now(),
    updated_by uuid
);


ALTER TABLE public.scoring_config OWNER TO postgres;

--
-- Name: super_admins; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.super_admins (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid,
    granted_by uuid,
    created_at timestamp with time zone DEFAULT now(),
    email text NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    last_login_at timestamp with time zone
);


ALTER TABLE public.super_admins OWNER TO postgres;

--
-- Name: support_tickets; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.support_tickets (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    raised_by uuid,
    category text,
    related_id uuid,
    routed_to text,
    status text DEFAULT 'open'::text,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT support_tickets_category_check CHECK ((category = ANY (ARRAY['theft_escalation'::text, 'event_report'::text, 'other'::text]))),
    CONSTRAINT support_tickets_routed_to_check CHECK ((routed_to = ANY (ARRAY['college_admin'::text, 'super_admin'::text]))),
    CONSTRAINT support_tickets_status_check CHECK ((status = ANY (ARRAY['open'::text, 'resolved'::text])))
);


ALTER TABLE public.support_tickets OWNER TO postgres;

--
-- Name: team_size_override_requests; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.team_size_override_requests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    ticket_tier_id uuid,
    organizer_id uuid,
    requested_max integer NOT NULL,
    routed_to text,
    status text DEFAULT 'pending'::text,
    granted_max integer,
    reviewed_by uuid,
    reviewed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT team_size_override_requests_requested_max_check CHECK ((requested_max > 0)),
    CONSTRAINT team_size_override_requests_routed_to_check CHECK ((routed_to = ANY (ARRAY['college_admin'::text, 'super_admin'::text]))),
    CONSTRAINT team_size_override_requests_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text])))
);


ALTER TABLE public.team_size_override_requests OWNER TO postgres;

--
-- Name: ticket_assignments; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.ticket_assignments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    ticket_id uuid,
    group_id uuid,
    recipient_id uuid,
    status text,
    skip_reason text,
    respond_by timestamp with time zone,
    assigned_at timestamp with time zone DEFAULT now(),
    responded_at timestamp with time zone,
    CONSTRAINT ticket_assignments_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'accepted'::text, 'skipped_ineligible'::text, 'expired'::text, 'revoked'::text])))
);


ALTER TABLE public.ticket_assignments OWNER TO postgres;

--
-- Name: ticket_scans; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.ticket_scans (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    ticket_id uuid,
    day_number integer NOT NULL,
    scanned_at timestamp with time zone NOT NULL,
    device_id text,
    synced_at timestamp with time zone DEFAULT now(),
    client_scan_id uuid,
    gate_id text
);


ALTER TABLE public.ticket_scans OWNER TO postgres;

--
-- Name: ticket_theft_reports; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.ticket_theft_reports (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    ticket_id uuid,
    reported_by uuid,
    report_number integer NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    status text DEFAULT 'pending'::text NOT NULL,
    routed_to text DEFAULT 'super_admin'::text NOT NULL,
    college_id uuid,
    reason text,
    reviewed_by uuid,
    reviewed_at timestamp with time zone,
    review_note text,
    replacement_ticket_id uuid,
    CONSTRAINT ticket_theft_reports_routed_to_check CHECK ((routed_to = ANY (ARRAY['college_admin'::text, 'super_admin'::text]))),
    CONSTRAINT ticket_theft_reports_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text])))
);


ALTER TABLE public.ticket_theft_reports OWNER TO postgres;

--
-- Name: ticket_tiers; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.ticket_tiers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_id uuid,
    name text NOT NULL,
    price numeric DEFAULT 0 NOT NULL,
    pool_capacity integer DEFAULT 0 NOT NULL,
    is_college_only boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    coupon_code text,
    discount_pct numeric,
    bulk_discount_threshold integer,
    bulk_discount_pct numeric,
    assignment_mode text DEFAULT 'flexible'::text NOT NULL,
    min_team_size integer DEFAULT 1 NOT NULL,
    max_team_size_override integer,
    valid_days integer DEFAULT 1 NOT NULL,
    CONSTRAINT ticket_tiers_assignment_mode_check CHECK ((assignment_mode = ANY (ARRAY['flexible'::text, 'locked_roster'::text]))),
    CONSTRAINT ticket_tiers_min_team_size_check CHECK ((min_team_size >= 1))
);


ALTER TABLE public.ticket_tiers OWNER TO postgres;

--
-- Name: tickets; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.tickets (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_id uuid,
    ticket_tier_id uuid,
    order_id uuid,
    owner_id uuid,
    verify_code text,
    price_paid numeric,
    policy_snapshot jsonb,
    status text DEFAULT 'issued'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now()
);


ALTER TABLE public.tickets OWNER TO postgres;

--
-- Name: user_group_members; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.user_group_members (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    group_id uuid,
    user_id uuid,
    status text,
    invited_at timestamp with time zone DEFAULT now(),
    responded_at timestamp with time zone,
    CONSTRAINT user_group_members_status_check CHECK ((status = ANY (ARRAY['invited'::text, 'accepted'::text, 'left'::text])))
);


ALTER TABLE public.user_group_members OWNER TO postgres;

--
-- Name: user_groups; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.user_groups (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_id uuid,
    name text,
    created_at timestamp with time zone DEFAULT now(),
    deleted_at timestamp with time zone,
    event_id uuid,
    join_key text,
    size integer,
    closed_at timestamp with time zone
);


ALTER TABLE public.user_groups OWNER TO postgres;

--
-- Name: users; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.users (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    email text NOT NULL,
    full_name text,
    avatar_url text,
    phone text,
    google_id text,
    college_id uuid,
    college_verified_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now(),
    customer_level text DEFAULT 'bronze'::text,
    lifetime_spend numeric DEFAULT 0,
    lifetime_events_attended integer DEFAULT 0,
    CONSTRAINT users_customer_level_check CHECK ((customer_level = ANY (ARRAY['bronze'::text, 'silver'::text, 'gold'::text, 'platinum'::text, 'prime'::text])))
);


ALTER TABLE public.users OWNER TO postgres;

--
-- Name: admin_escalations admin_escalations_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.admin_escalations
    ADD CONSTRAINT admin_escalations_pkey PRIMARY KEY (id);


--
-- Name: audit_log audit_log_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.audit_log
    ADD CONSTRAINT audit_log_pkey PRIMARY KEY (id);


--
-- Name: bulk_purchase_requests bulk_purchase_requests_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.bulk_purchase_requests
    ADD CONSTRAINT bulk_purchase_requests_pkey PRIMARY KEY (id);


--
-- Name: college_admin_flags college_admin_flags_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.college_admin_flags
    ADD CONSTRAINT college_admin_flags_pkey PRIMARY KEY (id);


--
-- Name: college_admins college_admins_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.college_admins
    ADD CONSTRAINT college_admins_pkey PRIMARY KEY (id);


--
-- Name: colleges colleges_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.colleges
    ADD CONSTRAINT colleges_pkey PRIMARY KEY (id);


--
-- Name: event_archives event_archives_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_archives
    ADD CONSTRAINT event_archives_pkey PRIMARY KEY (event_id);


--
-- Name: event_banners event_banners_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_banners
    ADD CONSTRAINT event_banners_pkey PRIMARY KEY (id);


--
-- Name: event_change_requests event_change_requests_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_change_requests
    ADD CONSTRAINT event_change_requests_pkey PRIMARY KEY (id);


--
-- Name: event_co_hosts event_co_hosts_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_co_hosts
    ADD CONSTRAINT event_co_hosts_pkey PRIMARY KEY (event_id, org_group_id);


--
-- Name: event_hypes event_hypes_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_hypes
    ADD CONSTRAINT event_hypes_pkey PRIMARY KEY (event_id, user_id);


--
-- Name: event_media event_media_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_media
    ADD CONSTRAINT event_media_pkey PRIMARY KEY (id);


--
-- Name: event_poll_votes event_poll_votes_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_poll_votes
    ADD CONSTRAINT event_poll_votes_pkey PRIMARY KEY (poll_id, user_id);


--
-- Name: event_polls event_polls_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_polls
    ADD CONSTRAINT event_polls_pkey PRIMARY KEY (id);


--
-- Name: event_reviews event_reviews_event_id_user_id_key; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_reviews
    ADD CONSTRAINT event_reviews_event_id_user_id_key UNIQUE (event_id, user_id);


--
-- Name: event_reviews event_reviews_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_reviews
    ADD CONSTRAINT event_reviews_pkey PRIMARY KEY (id);


--
-- Name: event_waitlist event_waitlist_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_waitlist
    ADD CONSTRAINT event_waitlist_pkey PRIMARY KEY (id);


--
-- Name: event_waitlist event_waitlist_ticket_tier_id_user_id_key; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_waitlist
    ADD CONSTRAINT event_waitlist_ticket_tier_id_user_id_key UNIQUE (ticket_tier_id, user_id);


--
-- Name: event_wishlist event_wishlist_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_wishlist
    ADD CONSTRAINT event_wishlist_pkey PRIMARY KEY (id);


--
-- Name: event_wishlist event_wishlist_user_id_event_id_key; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_wishlist
    ADD CONSTRAINT event_wishlist_user_id_event_id_key UNIQUE (user_id, event_id);


--
-- Name: events events_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.events
    ADD CONSTRAINT events_pkey PRIMARY KEY (id);


--
-- Name: events events_status_check; Type: CHECK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE public.events
    ADD CONSTRAINT events_status_check CHECK ((status = ANY ('{cancelled,completed,draft,early_access,expired,live,on_sale,ongoing,pending,postponed,sold_out}'::text[]))) NOT VALID;


--
-- Name: gate_scan_log gate_scan_log_client_scan_id_key; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.gate_scan_log
    ADD CONSTRAINT gate_scan_log_client_scan_id_key UNIQUE (client_scan_id);


--
-- Name: gate_scan_log gate_scan_log_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.gate_scan_log
    ADD CONSTRAINT gate_scan_log_pkey PRIMARY KEY (id);


--
-- Name: gate_tokens gate_tokens_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.gate_tokens
    ADD CONSTRAINT gate_tokens_pkey PRIMARY KEY (id);


--
-- Name: gate_tokens gate_tokens_token_hash_key; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.gate_tokens
    ADD CONSTRAINT gate_tokens_token_hash_key UNIQUE (token_hash);


--
-- Name: notification_preferences notification_preferences_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.notification_preferences
    ADD CONSTRAINT notification_preferences_pkey PRIMARY KEY (id);


--
-- Name: notification_preferences notification_preferences_user_id_type_key; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.notification_preferences
    ADD CONSTRAINT notification_preferences_user_id_type_key UNIQUE (user_id, type);


--
-- Name: notifications notifications_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.notifications
    ADD CONSTRAINT notifications_pkey PRIMARY KEY (id);


--
-- Name: event_banners one_banner_per_type_per_event; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_banners
    ADD CONSTRAINT one_banner_per_type_per_event UNIQUE (event_id, banner_type);


--
-- Name: orders orders_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_pkey PRIMARY KEY (id);


--
-- Name: org_bans org_bans_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_bans
    ADD CONSTRAINT org_bans_pkey PRIMARY KEY (id);


--
-- Name: org_contact_blocks org_contact_blocks_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_contact_blocks
    ADD CONSTRAINT org_contact_blocks_pkey PRIMARY KEY (user_id, org_group_id);


--
-- Name: org_feedback_requests org_feedback_requests_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_feedback_requests
    ADD CONSTRAINT org_feedback_requests_pkey PRIMARY KEY (id);


--
-- Name: org_flags org_flags_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_flags
    ADD CONSTRAINT org_flags_pkey PRIMARY KEY (id);


--
-- Name: org_follows org_follows_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_follows
    ADD CONSTRAINT org_follows_pkey PRIMARY KEY (id);


--
-- Name: org_follows org_follows_user_id_org_group_id_key; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_follows
    ADD CONSTRAINT org_follows_user_id_org_group_id_key UNIQUE (user_id, org_group_id);


--
-- Name: org_groups org_groups_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_groups
    ADD CONSTRAINT org_groups_pkey PRIMARY KEY (id);


--
-- Name: org_member_roles org_member_roles_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_member_roles
    ADD CONSTRAINT org_member_roles_pkey PRIMARY KEY (id);


--
-- Name: org_payouts org_payouts_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_payouts
    ADD CONSTRAINT org_payouts_pkey PRIMARY KEY (id);


--
-- Name: organizer_applications organizer_applications_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.organizer_applications
    ADD CONSTRAINT organizer_applications_pkey PRIMARY KEY (id);


--
-- Name: prime_passes prime_passes_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.prime_passes
    ADD CONSTRAINT prime_passes_pkey PRIMARY KEY (id);


--
-- Name: score_events score_events_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.score_events
    ADD CONSTRAINT score_events_pkey PRIMARY KEY (id);


--
-- Name: scoring_config scoring_config_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.scoring_config
    ADD CONSTRAINT scoring_config_pkey PRIMARY KEY (key);


--
-- Name: super_admins super_admins_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.super_admins
    ADD CONSTRAINT super_admins_pkey PRIMARY KEY (id);


--
-- Name: super_admins super_admins_user_id_key; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.super_admins
    ADD CONSTRAINT super_admins_user_id_key UNIQUE (user_id);


--
-- Name: support_tickets support_tickets_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.support_tickets
    ADD CONSTRAINT support_tickets_pkey PRIMARY KEY (id);


--
-- Name: team_size_override_requests team_size_override_requests_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.team_size_override_requests
    ADD CONSTRAINT team_size_override_requests_pkey PRIMARY KEY (id);


--
-- Name: ticket_assignments ticket_assignments_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.ticket_assignments
    ADD CONSTRAINT ticket_assignments_pkey PRIMARY KEY (id);


--
-- Name: ticket_scans ticket_scans_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.ticket_scans
    ADD CONSTRAINT ticket_scans_pkey PRIMARY KEY (id);


--
-- Name: ticket_scans ticket_scans_ticket_id_day_number_key; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.ticket_scans
    ADD CONSTRAINT ticket_scans_ticket_id_day_number_key UNIQUE (ticket_id, day_number);


--
-- Name: ticket_theft_reports ticket_theft_reports_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.ticket_theft_reports
    ADD CONSTRAINT ticket_theft_reports_pkey PRIMARY KEY (id);


--
-- Name: ticket_tiers ticket_tiers_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.ticket_tiers
    ADD CONSTRAINT ticket_tiers_pkey PRIMARY KEY (id);


--
-- Name: tickets tickets_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.tickets
    ADD CONSTRAINT tickets_pkey PRIMARY KEY (id);


--
-- Name: tickets tickets_status_check; Type: CHECK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE public.tickets
    ADD CONSTRAINT tickets_status_check CHECK ((status = ANY ('{cancelled,expired,issued,revoked,scanned,theft_reported,used}'::text[]))) NOT VALID;


--
-- Name: user_group_members user_group_members_group_id_user_id_key; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.user_group_members
    ADD CONSTRAINT user_group_members_group_id_user_id_key UNIQUE (group_id, user_id);


--
-- Name: user_group_members user_group_members_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.user_group_members
    ADD CONSTRAINT user_group_members_pkey PRIMARY KEY (id);


--
-- Name: user_groups user_groups_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.user_groups
    ADD CONSTRAINT user_groups_pkey PRIMARY KEY (id);


--
-- Name: users users_email_key; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_email_key UNIQUE (email);


--
-- Name: users users_google_id_key; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_google_id_key UNIQUE (google_id);


--
-- Name: users users_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);


--
-- Name: idx_event_archives_org; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_event_archives_org ON public.event_archives USING btree (org_group_id, starts_at DESC);


--
-- Name: idx_event_hypes_event; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_event_hypes_event ON public.event_hypes USING btree (event_id);


--
-- Name: idx_event_media_event; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_event_media_event ON public.event_media USING btree (event_id, placement, sort_order) WHERE (status = 'active'::text);


--
-- Name: idx_event_media_single_slot; Type: INDEX; Schema: public; Owner: postgres
--

CREATE UNIQUE INDEX idx_event_media_single_slot ON public.event_media USING btree (event_id, placement) WHERE ((status = 'active'::text) AND (placement = ANY (ARRAY['cover'::text, 'hero_video'::text, 'ticket_bg'::text, 'detail_bg'::text])));


--
-- Name: idx_event_reviews_event; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_event_reviews_event ON public.event_reviews USING btree (event_id);


--
-- Name: idx_events_college; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_events_college ON public.events USING btree (college_id);


--
-- Name: idx_events_ends_at; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_events_ends_at ON public.events USING btree (ends_at);


--
-- Name: idx_events_expired; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_events_expired ON public.events USING btree (expired_at) WHERE ((status = 'expired'::text) AND (purged_at IS NULL));


--
-- Name: idx_events_org; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_events_org ON public.events USING btree (org_group_id, starts_at DESC);


--
-- Name: idx_events_public_listing; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_events_public_listing ON public.events USING btree (status, visibility, starts_at);


--
-- Name: idx_events_title_trgm; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_events_title_trgm ON public.events USING gin (title extensions.gin_trgm_ops);


--
-- Name: idx_events_venue_trgm; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_events_venue_trgm ON public.events USING gin (venue extensions.gin_trgm_ops);


--
-- Name: idx_gate_scan_log_event; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_gate_scan_log_event ON public.gate_scan_log USING btree (event_id, received_at DESC);


--
-- Name: idx_gate_scan_log_ticket; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_gate_scan_log_ticket ON public.gate_scan_log USING btree (ticket_id, day_number);


--
-- Name: idx_gate_tokens_event; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_gate_tokens_event ON public.gate_tokens USING btree (event_id);


--
-- Name: idx_notifications_unread; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_notifications_unread ON public.notifications USING btree (user_id) WHERE (read_at IS NULL);


--
-- Name: idx_notifications_user; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_notifications_user ON public.notifications USING btree (user_id);


--
-- Name: idx_notifications_user_created; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_notifications_user_created ON public.notifications USING btree (user_id, created_at DESC);


--
-- Name: idx_orders_event_status; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_orders_event_status ON public.orders USING btree (event_id, status);


--
-- Name: idx_org_member_roles_org_user; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_org_member_roles_org_user ON public.org_member_roles USING btree (org_group_id, user_id);


--
-- Name: idx_org_member_roles_user; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_org_member_roles_user ON public.org_member_roles USING btree (user_id);


--
-- Name: idx_org_payouts_org; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_org_payouts_org ON public.org_payouts USING btree (org_group_id, created_at DESC);


--
-- Name: idx_prime_passes_one_active; Type: INDEX; Schema: public; Owner: postgres
--

CREATE UNIQUE INDEX idx_prime_passes_one_active ON public.prime_passes USING btree (user_id) WHERE (status = 'active'::text);


--
-- Name: idx_prime_passes_user_status; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_prime_passes_user_status ON public.prime_passes USING btree (user_id, status);


--
-- Name: idx_super_admins_email_lower; Type: INDEX; Schema: public; Owner: postgres
--

CREATE UNIQUE INDEX idx_super_admins_email_lower ON public.super_admins USING btree (lower(email));


--
-- Name: idx_theft_reports_status; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_theft_reports_status ON public.ticket_theft_reports USING btree (status, routed_to);


--
-- Name: idx_theft_reports_ticket; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_theft_reports_ticket ON public.ticket_theft_reports USING btree (ticket_id);


--
-- Name: idx_ticket_tiers_event; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_ticket_tiers_event ON public.ticket_tiers USING btree (event_id);


--
-- Name: idx_tickets_event_created; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_tickets_event_created ON public.tickets USING btree (event_id, created_at, id);


--
-- Name: idx_tickets_event_status; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_tickets_event_status ON public.tickets USING btree (event_id, status);


--
-- Name: idx_tickets_owner; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_tickets_owner ON public.tickets USING btree (owner_id, created_at DESC);


--
-- Name: idx_tickets_tier_status; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_tickets_tier_status ON public.tickets USING btree (ticket_tier_id, status);


--
-- Name: idx_tickets_verify_code; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_tickets_verify_code ON public.tickets USING btree (verify_code);


--
-- Name: idx_tickets_verify_code_trgm; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_tickets_verify_code_trgm ON public.tickets USING gin (verify_code extensions.gin_trgm_ops);


--
-- Name: one_pending_application_per_user; Type: INDEX; Schema: public; Owner: postgres
--

CREATE UNIQUE INDEX one_pending_application_per_user ON public.organizer_applications USING btree (applicant_id) WHERE (status = 'pending'::text);


--
-- Name: one_pending_bulk_request_per_buyer; Type: INDEX; Schema: public; Owner: postgres
--

CREATE UNIQUE INDEX one_pending_bulk_request_per_buyer ON public.bulk_purchase_requests USING btree (buyer_id, event_id) WHERE (status = 'pending'::text);


--
-- Name: ticket_assignments_group_idx; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX ticket_assignments_group_idx ON public.ticket_assignments USING btree (group_id);


--
-- Name: ticket_assignments_ticket_idx; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX ticket_assignments_ticket_idx ON public.ticket_assignments USING btree (ticket_id);


--
-- Name: user_group_members_unique_idx; Type: INDEX; Schema: public; Owner: postgres
--

CREATE UNIQUE INDEX user_group_members_unique_idx ON public.user_group_members USING btree (group_id, user_id);


--
-- Name: user_groups_event_idx; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX user_groups_event_idx ON public.user_groups USING btree (event_id);


--
-- Name: user_groups_join_key_uidx; Type: INDEX; Schema: public; Owner: postgres
--

CREATE UNIQUE INDEX user_groups_join_key_uidx ON public.user_groups USING btree (join_key) WHERE (join_key IS NOT NULL);


--
-- Name: events trg_events_derived_timestamps; Type: TRIGGER; Schema: public; Owner: postgres
--

CREATE TRIGGER trg_events_derived_timestamps BEFORE INSERT OR UPDATE OF starts_at ON public.events FOR EACH ROW EXECUTE FUNCTION public.set_events_derived_timestamps();


--
-- Name: admin_escalations admin_escalations_college_admin_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.admin_escalations
    ADD CONSTRAINT admin_escalations_college_admin_id_fkey FOREIGN KEY (college_admin_id) REFERENCES public.college_admins(id);


--
-- Name: audit_log audit_log_actor_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.audit_log
    ADD CONSTRAINT audit_log_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES public.users(id);


--
-- Name: bulk_purchase_requests bulk_purchase_requests_buyer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.bulk_purchase_requests
    ADD CONSTRAINT bulk_purchase_requests_buyer_id_fkey FOREIGN KEY (buyer_id) REFERENCES public.users(id);


--
-- Name: bulk_purchase_requests bulk_purchase_requests_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.bulk_purchase_requests
    ADD CONSTRAINT bulk_purchase_requests_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.events(id);


--
-- Name: college_admin_flags college_admin_flags_college_admin_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.college_admin_flags
    ADD CONSTRAINT college_admin_flags_college_admin_id_fkey FOREIGN KEY (college_admin_id) REFERENCES public.college_admins(id);


--
-- Name: college_admin_flags college_admin_flags_flagged_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.college_admin_flags
    ADD CONSTRAINT college_admin_flags_flagged_by_fkey FOREIGN KEY (flagged_by) REFERENCES public.users(id);


--
-- Name: college_admins college_admins_added_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.college_admins
    ADD CONSTRAINT college_admins_added_by_fkey FOREIGN KEY (added_by) REFERENCES public.users(id);


--
-- Name: college_admins college_admins_college_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.college_admins
    ADD CONSTRAINT college_admins_college_id_fkey FOREIGN KEY (college_id) REFERENCES public.colleges(id);


--
-- Name: college_admins college_admins_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.college_admins
    ADD CONSTRAINT college_admins_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: event_banners event_banners_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_banners
    ADD CONSTRAINT event_banners_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.events(id);


--
-- Name: event_banners event_banners_uploaded_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_banners
    ADD CONSTRAINT event_banners_uploaded_by_fkey FOREIGN KEY (uploaded_by) REFERENCES public.users(id);


--
-- Name: event_change_requests event_change_requests_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_change_requests
    ADD CONSTRAINT event_change_requests_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.events(id);


--
-- Name: event_change_requests event_change_requests_poll_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_change_requests
    ADD CONSTRAINT event_change_requests_poll_id_fkey FOREIGN KEY (poll_id) REFERENCES public.event_polls(id);


--
-- Name: event_change_requests event_change_requests_reviewed_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_change_requests
    ADD CONSTRAINT event_change_requests_reviewed_by_fkey FOREIGN KEY (reviewed_by) REFERENCES public.users(id);


--
-- Name: event_co_hosts event_co_hosts_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_co_hosts
    ADD CONSTRAINT event_co_hosts_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.events(id);


--
-- Name: event_co_hosts event_co_hosts_org_group_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_co_hosts
    ADD CONSTRAINT event_co_hosts_org_group_id_fkey FOREIGN KEY (org_group_id) REFERENCES public.org_groups(id);


--
-- Name: event_hypes event_hypes_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_hypes
    ADD CONSTRAINT event_hypes_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.events(id);


--
-- Name: event_hypes event_hypes_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_hypes
    ADD CONSTRAINT event_hypes_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: event_media event_media_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_media
    ADD CONSTRAINT event_media_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.events(id) ON DELETE CASCADE;


--
-- Name: event_media event_media_uploaded_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_media
    ADD CONSTRAINT event_media_uploaded_by_fkey FOREIGN KEY (uploaded_by) REFERENCES public.users(id);


--
-- Name: event_poll_votes event_poll_votes_poll_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_poll_votes
    ADD CONSTRAINT event_poll_votes_poll_id_fkey FOREIGN KEY (poll_id) REFERENCES public.event_polls(id);


--
-- Name: event_poll_votes event_poll_votes_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_poll_votes
    ADD CONSTRAINT event_poll_votes_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: event_polls event_polls_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_polls
    ADD CONSTRAINT event_polls_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.events(id);


--
-- Name: event_reviews event_reviews_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_reviews
    ADD CONSTRAINT event_reviews_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.events(id);


--
-- Name: event_reviews event_reviews_ticket_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_reviews
    ADD CONSTRAINT event_reviews_ticket_id_fkey FOREIGN KEY (ticket_id) REFERENCES public.tickets(id);


--
-- Name: event_reviews event_reviews_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_reviews
    ADD CONSTRAINT event_reviews_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: event_waitlist event_waitlist_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_waitlist
    ADD CONSTRAINT event_waitlist_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.events(id);


--
-- Name: event_waitlist event_waitlist_ticket_tier_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_waitlist
    ADD CONSTRAINT event_waitlist_ticket_tier_id_fkey FOREIGN KEY (ticket_tier_id) REFERENCES public.ticket_tiers(id);


--
-- Name: event_waitlist event_waitlist_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_waitlist
    ADD CONSTRAINT event_waitlist_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: event_wishlist event_wishlist_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_wishlist
    ADD CONSTRAINT event_wishlist_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.events(id);


--
-- Name: event_wishlist event_wishlist_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.event_wishlist
    ADD CONSTRAINT event_wishlist_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: events events_college_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.events
    ADD CONSTRAINT events_college_id_fkey FOREIGN KEY (college_id) REFERENCES public.colleges(id);


--
-- Name: events events_org_group_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.events
    ADD CONSTRAINT events_org_group_id_fkey FOREIGN KEY (org_group_id) REFERENCES public.org_groups(id);


--
-- Name: gate_scan_log gate_scan_log_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.gate_scan_log
    ADD CONSTRAINT gate_scan_log_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.events(id) ON DELETE CASCADE;


--
-- Name: gate_scan_log gate_scan_log_gate_token_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.gate_scan_log
    ADD CONSTRAINT gate_scan_log_gate_token_id_fkey FOREIGN KEY (gate_token_id) REFERENCES public.gate_tokens(id) ON DELETE SET NULL;


--
-- Name: gate_scan_log gate_scan_log_ticket_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.gate_scan_log
    ADD CONSTRAINT gate_scan_log_ticket_id_fkey FOREIGN KEY (ticket_id) REFERENCES public.tickets(id) ON DELETE SET NULL;


--
-- Name: gate_scan_log gate_scan_log_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.gate_scan_log
    ADD CONSTRAINT gate_scan_log_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: gate_tokens gate_tokens_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.gate_tokens
    ADD CONSTRAINT gate_tokens_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: gate_tokens gate_tokens_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.gate_tokens
    ADD CONSTRAINT gate_tokens_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.events(id) ON DELETE CASCADE;


--
-- Name: notification_preferences notification_preferences_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.notification_preferences
    ADD CONSTRAINT notification_preferences_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: notifications notifications_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.notifications
    ADD CONSTRAINT notifications_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: orders orders_buyer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_buyer_id_fkey FOREIGN KEY (buyer_id) REFERENCES public.users(id);


--
-- Name: orders orders_captain_ticket_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_captain_ticket_id_fkey FOREIGN KEY (captain_ticket_id) REFERENCES public.tickets(id);


--
-- Name: orders orders_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.events(id);


--
-- Name: org_bans org_bans_issued_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_bans
    ADD CONSTRAINT org_bans_issued_by_fkey FOREIGN KEY (issued_by) REFERENCES public.users(id);


--
-- Name: org_bans org_bans_org_group_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_bans
    ADD CONSTRAINT org_bans_org_group_id_fkey FOREIGN KEY (org_group_id) REFERENCES public.org_groups(id);


--
-- Name: org_contact_blocks org_contact_blocks_org_group_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_contact_blocks
    ADD CONSTRAINT org_contact_blocks_org_group_id_fkey FOREIGN KEY (org_group_id) REFERENCES public.org_groups(id);


--
-- Name: org_contact_blocks org_contact_blocks_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_contact_blocks
    ADD CONSTRAINT org_contact_blocks_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: org_feedback_requests org_feedback_requests_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_feedback_requests
    ADD CONSTRAINT org_feedback_requests_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.events(id);


--
-- Name: org_feedback_requests org_feedback_requests_org_group_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_feedback_requests
    ADD CONSTRAINT org_feedback_requests_org_group_id_fkey FOREIGN KEY (org_group_id) REFERENCES public.org_groups(id);


--
-- Name: org_feedback_requests org_feedback_requests_prime_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_feedback_requests
    ADD CONSTRAINT org_feedback_requests_prime_user_id_fkey FOREIGN KEY (prime_user_id) REFERENCES public.users(id);


--
-- Name: org_flags org_flags_flagged_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_flags
    ADD CONSTRAINT org_flags_flagged_by_fkey FOREIGN KEY (flagged_by) REFERENCES public.users(id);


--
-- Name: org_flags org_flags_org_group_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_flags
    ADD CONSTRAINT org_flags_org_group_id_fkey FOREIGN KEY (org_group_id) REFERENCES public.org_groups(id);


--
-- Name: org_follows org_follows_org_group_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_follows
    ADD CONSTRAINT org_follows_org_group_id_fkey FOREIGN KEY (org_group_id) REFERENCES public.org_groups(id);


--
-- Name: org_follows org_follows_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_follows
    ADD CONSTRAINT org_follows_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: org_groups org_groups_college_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_groups
    ADD CONSTRAINT org_groups_college_id_fkey FOREIGN KEY (college_id) REFERENCES public.colleges(id);


--
-- Name: org_member_roles org_member_roles_granted_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_member_roles
    ADD CONSTRAINT org_member_roles_granted_by_fkey FOREIGN KEY (granted_by) REFERENCES public.users(id);


--
-- Name: org_member_roles org_member_roles_org_group_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_member_roles
    ADD CONSTRAINT org_member_roles_org_group_id_fkey FOREIGN KEY (org_group_id) REFERENCES public.org_groups(id);


--
-- Name: org_member_roles org_member_roles_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_member_roles
    ADD CONSTRAINT org_member_roles_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: org_payouts org_payouts_order_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_payouts
    ADD CONSTRAINT org_payouts_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(id);


--
-- Name: org_payouts org_payouts_org_group_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.org_payouts
    ADD CONSTRAINT org_payouts_org_group_id_fkey FOREIGN KEY (org_group_id) REFERENCES public.org_groups(id);


--
-- Name: organizer_applications organizer_applications_applicant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.organizer_applications
    ADD CONSTRAINT organizer_applications_applicant_id_fkey FOREIGN KEY (applicant_id) REFERENCES public.users(id);


--
-- Name: organizer_applications organizer_applications_college_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.organizer_applications
    ADD CONSTRAINT organizer_applications_college_id_fkey FOREIGN KEY (college_id) REFERENCES public.colleges(id);


--
-- Name: organizer_applications organizer_applications_reviewed_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.organizer_applications
    ADD CONSTRAINT organizer_applications_reviewed_by_fkey FOREIGN KEY (reviewed_by) REFERENCES public.users(id);


--
-- Name: prime_passes prime_passes_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.prime_passes
    ADD CONSTRAINT prime_passes_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: score_events score_events_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.score_events
    ADD CONSTRAINT score_events_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.events(id);


--
-- Name: score_events score_events_org_group_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.score_events
    ADD CONSTRAINT score_events_org_group_id_fkey FOREIGN KEY (org_group_id) REFERENCES public.org_groups(id);


--
-- Name: scoring_config scoring_config_updated_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.scoring_config
    ADD CONSTRAINT scoring_config_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES public.users(id);


--
-- Name: super_admins super_admins_granted_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.super_admins
    ADD CONSTRAINT super_admins_granted_by_fkey FOREIGN KEY (granted_by) REFERENCES public.users(id);


--
-- Name: super_admins super_admins_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.super_admins
    ADD CONSTRAINT super_admins_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: support_tickets support_tickets_raised_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.support_tickets
    ADD CONSTRAINT support_tickets_raised_by_fkey FOREIGN KEY (raised_by) REFERENCES public.users(id);


--
-- Name: team_size_override_requests team_size_override_requests_organizer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.team_size_override_requests
    ADD CONSTRAINT team_size_override_requests_organizer_id_fkey FOREIGN KEY (organizer_id) REFERENCES public.users(id);


--
-- Name: team_size_override_requests team_size_override_requests_reviewed_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.team_size_override_requests
    ADD CONSTRAINT team_size_override_requests_reviewed_by_fkey FOREIGN KEY (reviewed_by) REFERENCES public.users(id);


--
-- Name: team_size_override_requests team_size_override_requests_ticket_tier_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.team_size_override_requests
    ADD CONSTRAINT team_size_override_requests_ticket_tier_id_fkey FOREIGN KEY (ticket_tier_id) REFERENCES public.ticket_tiers(id);


--
-- Name: ticket_assignments ticket_assignments_group_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.ticket_assignments
    ADD CONSTRAINT ticket_assignments_group_id_fkey FOREIGN KEY (group_id) REFERENCES public.user_groups(id);


--
-- Name: ticket_assignments ticket_assignments_recipient_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.ticket_assignments
    ADD CONSTRAINT ticket_assignments_recipient_id_fkey FOREIGN KEY (recipient_id) REFERENCES public.users(id);


--
-- Name: ticket_assignments ticket_assignments_ticket_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.ticket_assignments
    ADD CONSTRAINT ticket_assignments_ticket_id_fkey FOREIGN KEY (ticket_id) REFERENCES public.tickets(id);


--
-- Name: ticket_scans ticket_scans_ticket_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.ticket_scans
    ADD CONSTRAINT ticket_scans_ticket_id_fkey FOREIGN KEY (ticket_id) REFERENCES public.tickets(id);


--
-- Name: ticket_theft_reports ticket_theft_reports_college_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.ticket_theft_reports
    ADD CONSTRAINT ticket_theft_reports_college_id_fkey FOREIGN KEY (college_id) REFERENCES public.colleges(id);


--
-- Name: ticket_theft_reports ticket_theft_reports_replacement_ticket_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.ticket_theft_reports
    ADD CONSTRAINT ticket_theft_reports_replacement_ticket_id_fkey FOREIGN KEY (replacement_ticket_id) REFERENCES public.tickets(id);


--
-- Name: ticket_theft_reports ticket_theft_reports_reported_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.ticket_theft_reports
    ADD CONSTRAINT ticket_theft_reports_reported_by_fkey FOREIGN KEY (reported_by) REFERENCES public.users(id);


--
-- Name: ticket_theft_reports ticket_theft_reports_reviewed_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.ticket_theft_reports
    ADD CONSTRAINT ticket_theft_reports_reviewed_by_fkey FOREIGN KEY (reviewed_by) REFERENCES public.users(id);


--
-- Name: ticket_theft_reports ticket_theft_reports_ticket_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.ticket_theft_reports
    ADD CONSTRAINT ticket_theft_reports_ticket_id_fkey FOREIGN KEY (ticket_id) REFERENCES public.tickets(id);


--
-- Name: ticket_tiers ticket_tiers_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.ticket_tiers
    ADD CONSTRAINT ticket_tiers_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.events(id);


--
-- Name: tickets tickets_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.tickets
    ADD CONSTRAINT tickets_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.events(id);


--
-- Name: tickets tickets_order_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.tickets
    ADD CONSTRAINT tickets_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(id);


--
-- Name: tickets tickets_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.tickets
    ADD CONSTRAINT tickets_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES public.users(id);


--
-- Name: tickets tickets_ticket_tier_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.tickets
    ADD CONSTRAINT tickets_ticket_tier_id_fkey FOREIGN KEY (ticket_tier_id) REFERENCES public.ticket_tiers(id);


--
-- Name: user_group_members user_group_members_group_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.user_group_members
    ADD CONSTRAINT user_group_members_group_id_fkey FOREIGN KEY (group_id) REFERENCES public.user_groups(id);


--
-- Name: user_group_members user_group_members_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.user_group_members
    ADD CONSTRAINT user_group_members_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);


--
-- Name: user_groups user_groups_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.user_groups
    ADD CONSTRAINT user_groups_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.events(id) ON DELETE CASCADE;


--
-- Name: user_groups user_groups_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.user_groups
    ADD CONSTRAINT user_groups_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES public.users(id);


--
-- Name: users users_college_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_college_id_fkey FOREIGN KEY (college_id) REFERENCES public.colleges(id);


--
-- Name: admin_escalations; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.admin_escalations ENABLE ROW LEVEL SECURITY;

--
-- Name: audit_log; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;

--
-- Name: bulk_purchase_requests; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.bulk_purchase_requests ENABLE ROW LEVEL SECURITY;

--
-- Name: college_admin_flags; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.college_admin_flags ENABLE ROW LEVEL SECURITY;

--
-- Name: college_admins; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.college_admins ENABLE ROW LEVEL SECURITY;

--
-- Name: colleges; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.colleges ENABLE ROW LEVEL SECURITY;

--
-- Name: event_archives; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.event_archives ENABLE ROW LEVEL SECURITY;

--
-- Name: event_banners; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.event_banners ENABLE ROW LEVEL SECURITY;

--
-- Name: event_change_requests; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.event_change_requests ENABLE ROW LEVEL SECURITY;

--
-- Name: event_co_hosts; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.event_co_hosts ENABLE ROW LEVEL SECURITY;

--
-- Name: event_hypes; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.event_hypes ENABLE ROW LEVEL SECURITY;

--
-- Name: event_media; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.event_media ENABLE ROW LEVEL SECURITY;

--
-- Name: event_poll_votes; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.event_poll_votes ENABLE ROW LEVEL SECURITY;

--
-- Name: event_polls; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.event_polls ENABLE ROW LEVEL SECURITY;

--
-- Name: event_reviews; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.event_reviews ENABLE ROW LEVEL SECURITY;

--
-- Name: event_waitlist; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.event_waitlist ENABLE ROW LEVEL SECURITY;

--
-- Name: event_wishlist; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.event_wishlist ENABLE ROW LEVEL SECURITY;

--
-- Name: events; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.events ENABLE ROW LEVEL SECURITY;

--
-- Name: gate_scan_log; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.gate_scan_log ENABLE ROW LEVEL SECURITY;

--
-- Name: gate_tokens; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.gate_tokens ENABLE ROW LEVEL SECURITY;

--
-- Name: tickets holders and staff read tickets; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY "holders and staff read tickets" ON public.tickets FOR SELECT TO authenticated USING (((owner_id = auth.uid()) OR (EXISTS ( SELECT 1
   FROM public.events e
  WHERE ((e.id = tickets.event_id) AND public.festify_org_capability(e.org_group_id, 'attendees.view'::text))))));


--
-- Name: org_member_roles members read own org roles; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY "members read own org roles" ON public.org_member_roles FOR SELECT TO authenticated USING (((user_id = auth.uid()) OR public.festify_org_capability(org_group_id, 'roles.manage'::text)));


--
-- Name: notification_preferences; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.notification_preferences ENABLE ROW LEVEL SECURITY;

--
-- Name: notifications; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;

--
-- Name: orders; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;

--
-- Name: org_bans; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.org_bans ENABLE ROW LEVEL SECURITY;

--
-- Name: org_contact_blocks; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.org_contact_blocks ENABLE ROW LEVEL SECURITY;

--
-- Name: org_feedback_requests; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.org_feedback_requests ENABLE ROW LEVEL SECURITY;

--
-- Name: org_flags; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.org_flags ENABLE ROW LEVEL SECURITY;

--
-- Name: org_follows; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.org_follows ENABLE ROW LEVEL SECURITY;

--
-- Name: org_groups; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.org_groups ENABLE ROW LEVEL SECURITY;

--
-- Name: org_member_roles; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.org_member_roles ENABLE ROW LEVEL SECURITY;

--
-- Name: org_payouts; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.org_payouts ENABLE ROW LEVEL SECURITY;

--
-- Name: organizer_applications; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.organizer_applications ENABLE ROW LEVEL SECURITY;

--
-- Name: org_payouts owners read payouts; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY "owners read payouts" ON public.org_payouts FOR SELECT TO authenticated USING (public.festify_org_capability(org_group_id, 'payouts.view'::text));


--
-- Name: prime_passes; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.prime_passes ENABLE ROW LEVEL SECURITY;

--
-- Name: colleges public read; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY "public read" ON public.colleges FOR SELECT USING (true);


--
-- Name: event_banners public read; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY "public read" ON public.event_banners FOR SELECT USING ((status = 'active'::text));


--
-- Name: event_hypes public read; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY "public read" ON public.event_hypes FOR SELECT USING (true);


--
-- Name: event_reviews public read; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY "public read" ON public.event_reviews FOR SELECT USING (true);


--
-- Name: events public read; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY "public read" ON public.events FOR SELECT USING (((visibility = 'public'::text) AND (status <> ALL (ARRAY['draft'::text, 'pending'::text, 'cancelled'::text]))));


--
-- Name: org_groups public read; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY "public read" ON public.org_groups FOR SELECT USING (true);


--
-- Name: ticket_tiers public read; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY "public read" ON public.ticket_tiers FOR SELECT USING (true);


--
-- Name: ticket_scans scanners read scans; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY "scanners read scans" ON public.ticket_scans FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM (public.tickets t
     JOIN public.events e ON ((e.id = t.event_id)))
  WHERE ((t.id = ticket_scans.ticket_id) AND public.festify_org_capability(e.org_group_id, 'scanner.use'::text)))));


--
-- Name: score_events; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.score_events ENABLE ROW LEVEL SECURITY;

--
-- Name: scoring_config; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.scoring_config ENABLE ROW LEVEL SECURITY;

--
-- Name: super_admins; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.super_admins ENABLE ROW LEVEL SECURITY;

--
-- Name: support_tickets; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.support_tickets ENABLE ROW LEVEL SECURITY;

--
-- Name: team_size_override_requests; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.team_size_override_requests ENABLE ROW LEVEL SECURITY;

--
-- Name: ticket_assignments; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.ticket_assignments ENABLE ROW LEVEL SECURITY;

--
-- Name: ticket_scans; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.ticket_scans ENABLE ROW LEVEL SECURITY;

--
-- Name: ticket_theft_reports; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.ticket_theft_reports ENABLE ROW LEVEL SECURITY;

--
-- Name: ticket_tiers; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.ticket_tiers ENABLE ROW LEVEL SECURITY;

--
-- Name: tickets; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.tickets ENABLE ROW LEVEL SECURITY;

--
-- Name: user_group_members; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.user_group_members ENABLE ROW LEVEL SECURITY;

--
-- Name: user_groups; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.user_groups ENABLE ROW LEVEL SECURITY;

--
-- Name: users; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;

--
-- Name: SCHEMA public; Type: ACL; Schema: -; Owner: pg_database_owner
--

GRANT USAGE ON SCHEMA public TO postgres;
GRANT USAGE ON SCHEMA public TO anon;
GRANT USAGE ON SCHEMA public TO authenticated;
GRANT USAGE ON SCHEMA public TO service_role;


--
-- Name: FUNCTION festify_event_stats(event_ids uuid[]); Type: ACL; Schema: public; Owner: postgres
--

REVOKE ALL ON FUNCTION public.festify_event_stats(event_ids uuid[]) FROM PUBLIC;
GRANT ALL ON FUNCTION public.festify_event_stats(event_ids uuid[]) TO service_role;


--
-- Name: FUNCTION festify_gate_counts(p_event uuid); Type: ACL; Schema: public; Owner: postgres
--

REVOKE ALL ON FUNCTION public.festify_gate_counts(p_event uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.festify_gate_counts(p_event uuid) TO service_role;


--
-- Name: FUNCTION festify_org_capability(org uuid, cap text); Type: ACL; Schema: public; Owner: postgres
--

REVOKE ALL ON FUNCTION public.festify_org_capability(org uuid, cap text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.festify_org_capability(org uuid, cap text) TO anon;
GRANT ALL ON FUNCTION public.festify_org_capability(org uuid, cap text) TO authenticated;
GRANT ALL ON FUNCTION public.festify_org_capability(org uuid, cap text) TO service_role;


--
-- Name: FUNCTION festify_tier_sold(tier_ids uuid[]); Type: ACL; Schema: public; Owner: postgres
--

REVOKE ALL ON FUNCTION public.festify_tier_sold(tier_ids uuid[]) FROM PUBLIC;
GRANT ALL ON FUNCTION public.festify_tier_sold(tier_ids uuid[]) TO service_role;


--
-- Name: FUNCTION set_events_derived_timestamps(); Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON FUNCTION public.set_events_derived_timestamps() TO anon;
GRANT ALL ON FUNCTION public.set_events_derived_timestamps() TO authenticated;
GRANT ALL ON FUNCTION public.set_events_derived_timestamps() TO service_role;


--
-- Name: TABLE admin_escalations; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.admin_escalations TO anon;
GRANT ALL ON TABLE public.admin_escalations TO authenticated;
GRANT ALL ON TABLE public.admin_escalations TO service_role;


--
-- Name: TABLE audit_log; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.audit_log TO anon;
GRANT ALL ON TABLE public.audit_log TO authenticated;
GRANT ALL ON TABLE public.audit_log TO service_role;


--
-- Name: TABLE bulk_purchase_requests; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.bulk_purchase_requests TO anon;
GRANT ALL ON TABLE public.bulk_purchase_requests TO authenticated;
GRANT ALL ON TABLE public.bulk_purchase_requests TO service_role;


--
-- Name: TABLE college_admin_flags; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.college_admin_flags TO anon;
GRANT ALL ON TABLE public.college_admin_flags TO authenticated;
GRANT ALL ON TABLE public.college_admin_flags TO service_role;


--
-- Name: TABLE college_admins; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.college_admins TO anon;
GRANT ALL ON TABLE public.college_admins TO authenticated;
GRANT ALL ON TABLE public.college_admins TO service_role;


--
-- Name: TABLE colleges; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.colleges TO anon;
GRANT ALL ON TABLE public.colleges TO authenticated;
GRANT ALL ON TABLE public.colleges TO service_role;


--
-- Name: TABLE event_archives; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.event_archives TO anon;
GRANT ALL ON TABLE public.event_archives TO authenticated;
GRANT ALL ON TABLE public.event_archives TO service_role;


--
-- Name: TABLE event_banners; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.event_banners TO anon;
GRANT ALL ON TABLE public.event_banners TO authenticated;
GRANT ALL ON TABLE public.event_banners TO service_role;


--
-- Name: TABLE event_change_requests; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.event_change_requests TO anon;
GRANT ALL ON TABLE public.event_change_requests TO authenticated;
GRANT ALL ON TABLE public.event_change_requests TO service_role;


--
-- Name: TABLE event_co_hosts; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.event_co_hosts TO anon;
GRANT ALL ON TABLE public.event_co_hosts TO authenticated;
GRANT ALL ON TABLE public.event_co_hosts TO service_role;


--
-- Name: TABLE event_hypes; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.event_hypes TO anon;
GRANT ALL ON TABLE public.event_hypes TO authenticated;
GRANT ALL ON TABLE public.event_hypes TO service_role;


--
-- Name: TABLE event_media; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.event_media TO anon;
GRANT ALL ON TABLE public.event_media TO authenticated;
GRANT ALL ON TABLE public.event_media TO service_role;


--
-- Name: TABLE event_poll_votes; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.event_poll_votes TO anon;
GRANT ALL ON TABLE public.event_poll_votes TO authenticated;
GRANT ALL ON TABLE public.event_poll_votes TO service_role;


--
-- Name: TABLE event_polls; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.event_polls TO anon;
GRANT ALL ON TABLE public.event_polls TO authenticated;
GRANT ALL ON TABLE public.event_polls TO service_role;


--
-- Name: TABLE event_reviews; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.event_reviews TO anon;
GRANT ALL ON TABLE public.event_reviews TO authenticated;
GRANT ALL ON TABLE public.event_reviews TO service_role;


--
-- Name: TABLE event_waitlist; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.event_waitlist TO anon;
GRANT ALL ON TABLE public.event_waitlist TO authenticated;
GRANT ALL ON TABLE public.event_waitlist TO service_role;


--
-- Name: TABLE event_wishlist; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.event_wishlist TO anon;
GRANT ALL ON TABLE public.event_wishlist TO authenticated;
GRANT ALL ON TABLE public.event_wishlist TO service_role;


--
-- Name: TABLE events; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.events TO anon;
GRANT ALL ON TABLE public.events TO authenticated;
GRANT ALL ON TABLE public.events TO service_role;


--
-- Name: TABLE gate_scan_log; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.gate_scan_log TO anon;
GRANT ALL ON TABLE public.gate_scan_log TO authenticated;
GRANT ALL ON TABLE public.gate_scan_log TO service_role;


--
-- Name: TABLE gate_tokens; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.gate_tokens TO anon;
GRANT ALL ON TABLE public.gate_tokens TO authenticated;
GRANT ALL ON TABLE public.gate_tokens TO service_role;


--
-- Name: TABLE notification_preferences; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.notification_preferences TO anon;
GRANT ALL ON TABLE public.notification_preferences TO authenticated;
GRANT ALL ON TABLE public.notification_preferences TO service_role;


--
-- Name: TABLE notifications; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.notifications TO anon;
GRANT ALL ON TABLE public.notifications TO authenticated;
GRANT ALL ON TABLE public.notifications TO service_role;


--
-- Name: TABLE orders; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.orders TO anon;
GRANT ALL ON TABLE public.orders TO authenticated;
GRANT ALL ON TABLE public.orders TO service_role;


--
-- Name: TABLE org_bans; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.org_bans TO anon;
GRANT ALL ON TABLE public.org_bans TO authenticated;
GRANT ALL ON TABLE public.org_bans TO service_role;


--
-- Name: TABLE org_contact_blocks; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.org_contact_blocks TO anon;
GRANT ALL ON TABLE public.org_contact_blocks TO authenticated;
GRANT ALL ON TABLE public.org_contact_blocks TO service_role;


--
-- Name: TABLE org_feedback_requests; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.org_feedback_requests TO anon;
GRANT ALL ON TABLE public.org_feedback_requests TO authenticated;
GRANT ALL ON TABLE public.org_feedback_requests TO service_role;


--
-- Name: TABLE org_flags; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.org_flags TO anon;
GRANT ALL ON TABLE public.org_flags TO authenticated;
GRANT ALL ON TABLE public.org_flags TO service_role;


--
-- Name: TABLE org_follows; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.org_follows TO anon;
GRANT ALL ON TABLE public.org_follows TO authenticated;
GRANT ALL ON TABLE public.org_follows TO service_role;


--
-- Name: TABLE org_groups; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.org_groups TO anon;
GRANT ALL ON TABLE public.org_groups TO authenticated;
GRANT ALL ON TABLE public.org_groups TO service_role;


--
-- Name: TABLE org_member_roles; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.org_member_roles TO anon;
GRANT ALL ON TABLE public.org_member_roles TO authenticated;
GRANT ALL ON TABLE public.org_member_roles TO service_role;


--
-- Name: TABLE org_payouts; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.org_payouts TO anon;
GRANT ALL ON TABLE public.org_payouts TO authenticated;
GRANT ALL ON TABLE public.org_payouts TO service_role;


--
-- Name: TABLE organizer_applications; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.organizer_applications TO anon;
GRANT ALL ON TABLE public.organizer_applications TO authenticated;
GRANT ALL ON TABLE public.organizer_applications TO service_role;


--
-- Name: TABLE prime_passes; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.prime_passes TO anon;
GRANT ALL ON TABLE public.prime_passes TO authenticated;
GRANT ALL ON TABLE public.prime_passes TO service_role;


--
-- Name: TABLE score_events; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.score_events TO anon;
GRANT ALL ON TABLE public.score_events TO authenticated;
GRANT ALL ON TABLE public.score_events TO service_role;


--
-- Name: TABLE scoring_config; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.scoring_config TO anon;
GRANT ALL ON TABLE public.scoring_config TO authenticated;
GRANT ALL ON TABLE public.scoring_config TO service_role;


--
-- Name: TABLE super_admins; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.super_admins TO anon;
GRANT ALL ON TABLE public.super_admins TO authenticated;
GRANT ALL ON TABLE public.super_admins TO service_role;


--
-- Name: TABLE support_tickets; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.support_tickets TO anon;
GRANT ALL ON TABLE public.support_tickets TO authenticated;
GRANT ALL ON TABLE public.support_tickets TO service_role;


--
-- Name: TABLE team_size_override_requests; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.team_size_override_requests TO anon;
GRANT ALL ON TABLE public.team_size_override_requests TO authenticated;
GRANT ALL ON TABLE public.team_size_override_requests TO service_role;


--
-- Name: TABLE ticket_assignments; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.ticket_assignments TO anon;
GRANT ALL ON TABLE public.ticket_assignments TO authenticated;
GRANT ALL ON TABLE public.ticket_assignments TO service_role;


--
-- Name: TABLE ticket_scans; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.ticket_scans TO anon;
GRANT ALL ON TABLE public.ticket_scans TO authenticated;
GRANT ALL ON TABLE public.ticket_scans TO service_role;


--
-- Name: TABLE ticket_theft_reports; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.ticket_theft_reports TO anon;
GRANT ALL ON TABLE public.ticket_theft_reports TO authenticated;
GRANT ALL ON TABLE public.ticket_theft_reports TO service_role;


--
-- Name: TABLE ticket_tiers; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.ticket_tiers TO anon;
GRANT ALL ON TABLE public.ticket_tiers TO authenticated;
GRANT ALL ON TABLE public.ticket_tiers TO service_role;


--
-- Name: TABLE tickets; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.tickets TO anon;
GRANT ALL ON TABLE public.tickets TO authenticated;
GRANT ALL ON TABLE public.tickets TO service_role;


--
-- Name: TABLE user_group_members; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.user_group_members TO anon;
GRANT ALL ON TABLE public.user_group_members TO authenticated;
GRANT ALL ON TABLE public.user_group_members TO service_role;


--
-- Name: TABLE user_groups; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.user_groups TO anon;
GRANT ALL ON TABLE public.user_groups TO authenticated;
GRANT ALL ON TABLE public.user_groups TO service_role;


--
-- Name: TABLE users; Type: ACL; Schema: public; Owner: postgres
--

GRANT ALL ON TABLE public.users TO anon;
GRANT ALL ON TABLE public.users TO authenticated;
GRANT ALL ON TABLE public.users TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR SEQUENCES; Type: DEFAULT ACL; Schema: public; Owner: postgres
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO postgres;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO anon;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR SEQUENCES; Type: DEFAULT ACL; Schema: public; Owner: supabase_admin
--

ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON SEQUENCES TO postgres;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON SEQUENCES TO anon;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON SEQUENCES TO authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON SEQUENCES TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: public; Owner: postgres
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON FUNCTIONS TO postgres;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON FUNCTIONS TO authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON FUNCTIONS TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: public; Owner: supabase_admin
--

ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON FUNCTIONS TO postgres;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON FUNCTIONS TO authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON FUNCTIONS TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: public; Owner: postgres
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES TO postgres;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES TO anon;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES TO authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: public; Owner: supabase_admin
--

ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON TABLES TO postgres;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON TABLES TO anon;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON TABLES TO authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON TABLES TO service_role;


--
-- PostgreSQL database dump complete
--

\unrestrict E0Z2pbg1UOMgpUK15TohcUFS65owTvWCdpZiBg7VbcADCDtiEEIhSPu8QhB4cMc

