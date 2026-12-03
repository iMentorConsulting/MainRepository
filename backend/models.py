from sqlalchemy import Column, Integer, String, Float, Boolean, Date, DateTime, Text, ForeignKey
from sqlalchemy.orm import relationship
from database import Base
from datetime import datetime
import secrets


class AvailabilityRule(Base):
    __tablename__ = 'availability_rules'
    id = Column(Integer, primary_key=True, autoincrement=True)
    tenant = Column(String(50), nullable=False, index=True)
    unit_id = Column(Integer, ForeignKey('units.id'), nullable=False)
    date = Column(Date, nullable=False)
    status = Column(String(20), default='open')          # open | stop_sales
    availability = Column(Integer, nullable=True)        # None = unlimited
    min_stay = Column(Integer, nullable=True)
    max_stay = Column(Integer, nullable=True)
    checkin_restriction = Column(String(20), default='allowed')  # allowed | no_checkin | no_checkout | no_checkinout | required
    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow)
    unit = relationship('Unit', foreign_keys=[unit_id])


class TenantRecord(Base):
    __tablename__ = 'tenant_records'
    id = Column(String(64), primary_key=True)
    name = Column(String(200), nullable=False)
    password = Column(String(200), nullable=False)
    is_active = Column(Boolean, default=True)
    created_at = Column(DateTime, default=datetime.utcnow)


def _token():
    return secrets.token_urlsafe(32)


class Property(Base):
    """A property (κατάλυμα) — e.g. a villa collection or a suites complex — under one business login."""
    __tablename__ = "properties"

    id = Column(Integer, primary_key=True, index=True)
    tenant = Column(String(50), nullable=False, index=True)
    name = Column(String(200), nullable=False)
    legal_name = Column(String(200), nullable=True)
    vat_number = Column(String(50), nullable=True)
    address = Column(String(300), nullable=True)
    is_active = Column(Boolean, default=True)
    created_at = Column(DateTime, default=datetime.utcnow)


class RoomType(Base):
    """What is sold on the platforms (e.g. Riviera Loft); its units are the physical rooms/villas."""
    __tablename__ = "room_types"

    id = Column(Integer, primary_key=True, index=True)
    tenant = Column(String(50), nullable=False, index=True)
    property_id = Column(Integer, ForeignKey("properties.id"), nullable=False, index=True)
    name = Column(String(200), nullable=False)
    unit_prefix = Column(String(100), nullable=True)
    capacity = Column(Integer, default=2)
    base_price = Column(Float, default=0.0)
    description = Column(Text, nullable=True)
    sort_order = Column(Integer, default=0)
    widget_token = Column(String(64), nullable=True, index=True)  # one availability widget per type
    is_active = Column(Boolean, default=True)
    created_at = Column(DateTime, default=datetime.utcnow)


class Unit(Base):
    __tablename__ = "units"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(100), nullable=False)
    type = Column(String(50), nullable=False)
    capacity = Column(Integer, nullable=False, default=2)
    description = Column(Text)
    base_price = Column(Float, nullable=False, default=0.0)
    is_active = Column(Boolean, default=True)
    ical_url = Column(String(500), nullable=True)
    ical_export_token = Column(String(64), nullable=True, index=True)
    widget_token = Column(String(64), nullable=True, index=True)
    owner_id = Column(Integer, ForeignKey("owners.id"), nullable=True)
    beds24_prop_id = Column(Integer, nullable=True)
    beds24_room_id = Column(Integer, nullable=True)
    property_id = Column(Integer, ForeignKey("properties.id"), nullable=True, index=True)
    room_type_id = Column(Integer, ForeignKey("room_types.id"), nullable=True, index=True)
    tenant = Column(String(50), nullable=False, default='evaivoni', index=True)
    created_at = Column(DateTime, default=datetime.utcnow)

    bookings = relationship("Booking", back_populates="unit")


class Customer(Base):
    __tablename__ = "customers"

    id = Column(Integer, primary_key=True, index=True)
    first_name = Column(String(100), nullable=False)
    last_name = Column(String(100), nullable=False)
    email = Column(String(200))
    phone = Column(String(50))
    nationality = Column(String(50))
    id_number = Column(String(100))
    notes = Column(Text)
    tenant = Column(String(50), nullable=False, default='evaivoni', index=True)
    created_at = Column(DateTime, default=datetime.utcnow)

    bookings = relationship("Booking", back_populates="customer")


class Booking(Base):
    __tablename__ = "bookings"

    id = Column(Integer, primary_key=True, index=True)
    unit_id = Column(Integer, ForeignKey("units.id"), nullable=False)
    customer_id = Column(Integer, ForeignKey("customers.id"), nullable=False)
    channel = Column(String(50), nullable=False)
    check_in = Column(Date, nullable=False)
    check_out = Column(Date, nullable=False)
    guests = Column(Integer, nullable=False, default=1)
    total_price = Column(Float, nullable=False, default=0.0)
    commission = Column(Float, default=0.0)
    commission_percent = Column(Float, default=0.0)
    status = Column(String(20), nullable=False, default="confirmed")
    is_billed = Column(Boolean, default=False)
    notes = Column(Text)
    ical_uid = Column(String(200), nullable=True, index=True)
    reply_email = Column(String(300), nullable=True)
    tenant = Column(String(50), nullable=False, default='evaivoni', index=True)
    created_at = Column(DateTime, default=datetime.utcnow)

    unit = relationship("Unit", back_populates="bookings")
    customer = relationship("Customer", back_populates="bookings")


class GuestCommunication(Base):
    __tablename__ = 'guest_communications'
    id = Column(Integer, primary_key=True, autoincrement=True)
    tenant = Column(String(50), nullable=False, index=True)
    booking_id = Column(Integer, ForeignKey('bookings.id'), nullable=False)
    channel = Column(String(30), default='airbnb')       # airbnb / booking / direct
    direction = Column(String(10), default='in')          # in / out
    subject = Column(Text, nullable=True)
    body_preview = Column(Text, nullable=True)
    body = Column(Text, nullable=True)
    relay_email = Column(String(300), nullable=True)
    sent_at = Column(DateTime, nullable=True)
    message_id = Column(String(500), nullable=True)       # email Message-ID header for dedup
    is_read = Column(Boolean, default=False, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)
    booking = relationship('Booking', foreign_keys=[booking_id])


class CleaningSettings(Base):
    __tablename__ = 'cleaning_settings'

    id = Column(Integer, primary_key=True)
    tenant = Column(String(50), nullable=False, unique=True, index=True)
    clean_every_days = Column(Integer, default=3)
    linen_every_days = Column(Integer, default=5)


class GuestToken(Base):
    __tablename__ = 'guest_tokens'

    id = Column(Integer, primary_key=True)
    booking_id = Column(Integer, ForeignKey('bookings.id'), nullable=False)
    tenant = Column(String(50), nullable=False, index=True)
    token = Column(String(64), unique=True, nullable=False, index=True, default=_token)
    is_verified = Column(Boolean, default=False)
    is_active = Column(Boolean, default=True)
    view_count = Column(Integer, default=0)
    last_viewed = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)


class WelcomeGuideItem(Base):
    __tablename__ = 'welcome_guide_items'

    id = Column(Integer, primary_key=True)
    tenant = Column(String(50), nullable=False, index=True)
    unit_id = Column(Integer, ForeignKey('units.id'), nullable=True)
    category = Column(String(50), nullable=False)
    title = Column(String(200), nullable=False)
    content = Column(Text, nullable=False)
    sort_order = Column(Integer, default=0)
    is_active = Column(Boolean, default=True)


class LocalRecommendation(Base):
    __tablename__ = 'local_recommendations'

    id = Column(Integer, primary_key=True)
    tenant = Column(String(50), nullable=False, index=True)
    category = Column(String(50), nullable=False)
    name = Column(String(200), nullable=False)
    description = Column(Text)
    phone = Column(String(50))
    website = Column(String(500))
    address = Column(String(300))
    maps_url = Column(String(500))
    sort_order = Column(Integer, default=0)
    is_active = Column(Boolean, default=True)


class MarketplaceItem(Base):
    __tablename__ = 'marketplace_items'

    id = Column(Integer, primary_key=True)
    tenant = Column(String(50), nullable=False, index=True)
    title = Column(String(200), nullable=False)
    description = Column(Text)
    price = Column(Float, default=0.0)
    is_available = Column(Boolean, default=True)
    sort_order = Column(Integer, default=0)


class ServiceRequest(Base):
    __tablename__ = 'service_requests'

    id = Column(Integer, primary_key=True)
    booking_id = Column(Integer, ForeignKey('bookings.id'), nullable=False)
    tenant = Column(String(50), nullable=False, index=True)
    marketplace_item_id = Column(Integer, ForeignKey('marketplace_items.id'), nullable=True)
    service_type = Column(String(100), nullable=False)
    description = Column(Text)
    status = Column(String(20), default='received')
    notes = Column(Text)
    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow)


class GuestMessage(Base):
    __tablename__ = 'guest_messages'

    id = Column(Integer, primary_key=True)
    booking_id = Column(Integer, ForeignKey('bookings.id'), nullable=False)
    tenant = Column(String(50), nullable=False, index=True)
    sender = Column(String(10), nullable=False)  # guest, manager, ai
    message = Column(Text, nullable=False)
    photo_path = Column(String(500))
    message_type = Column(String(20), default='chat')  # chat, issue_report, ai_response
    is_read = Column(Boolean, default=False)
    created_at = Column(DateTime, default=datetime.utcnow)


class GuestPortalSettings(Base):
    __tablename__ = 'guest_portal_settings'

    id = Column(Integer, primary_key=True)
    tenant = Column(String(50), nullable=False, unique=True, index=True)
    welcome_message = Column(Text, default='Welcome! We hope you enjoy your stay.')
    checkin_time = Column(String(10), default='14:00')
    checkout_time = Column(String(10), default='11:00')
    manager_phone = Column(String(50))
    manager_email = Column(String(200))
    emergency_contact = Column(String(200))
    hospital_name = Column(String(200))
    hospital_phone = Column(String(50))
    police_phone = Column(String(20), default='100')
    ambulance_phone = Column(String(20), default='166')
    fire_phone = Column(String(20), default='199')
    from_name = Column(String(100))
    # Per-tenant SMTP (overrides Railway env vars when set)
    smtp_host = Column(String(200))
    smtp_port = Column(Integer, default=587)
    smtp_user = Column(String(200))
    smtp_pass = Column(String(200))
    notification_email = Column(String(200))
    # Automated email settings
    auto_email_enabled = Column(Boolean, default=True)
    pre_arrival_days_1 = Column(Integer, default=3)
    pre_arrival_days_2 = Column(Integer, default=1)
    post_departure_enabled = Column(Boolean, default=True)
    review_url = Column(String(500))
    # Email templates (custom text — overrides defaults when set)
    pre_arrival_subject = Column(String(300))
    pre_arrival_message = Column(Text)
    post_departure_subject = Column(String(300))
    post_departure_message = Column(Text)
    beds24_api_key = Column(Text, nullable=True)        # legacy long-life token (read-only)
    beds24_v1_api_key = Column(Text, nullable=True)     # v1 account access key
    beds24_refresh_token = Column(Text, nullable=True)  # v2 refresh token from invite code flow
    # IMAP email scanning for guest data extraction
    imap_host = Column(String(200))
    imap_port = Column(Integer, default=993)
    imap_user = Column(String(200))
    imap_pass = Column(String(200))


class BookingInquiry(Base):
    __tablename__ = "booking_inquiries"

    id = Column(Integer, primary_key=True, index=True)
    tenant = Column(String(50), nullable=False, index=True)
    unit_id = Column(Integer, ForeignKey("units.id"), nullable=False)
    guest_name = Column(String(200), nullable=False)
    guest_email = Column(String(200), nullable=False)
    guest_phone = Column(String(50))
    check_in = Column(Date, nullable=False)
    check_out = Column(Date, nullable=False)
    guests = Column(Integer, default=1)
    message = Column(Text)
    status = Column(String(20), default="pending")  # pending | confirmed | declined
    created_at = Column(DateTime, default=datetime.utcnow)

    unit = relationship("Unit")


class Expense(Base):
    __tablename__ = "expenses"

    id = Column(Integer, primary_key=True, index=True)
    tenant = Column(String(50), nullable=False, index=True)
    date = Column(Date, nullable=False)
    category = Column(String(100), nullable=False)
    item = Column(String(300), nullable=False)
    vendor = Column(String(200))
    amount = Column(Float, nullable=False, default=0.0)
    unit_id = Column(Integer, ForeignKey("units.id"), nullable=True)
    unit_type = Column(String(50), nullable=True)
    # Period the expense relates to (e.g. an August power bill issued in October); empty = the issue date
    period_from = Column(Date, nullable=True)
    period_to = Column(Date, nullable=True)
    notes = Column(Text)
    created_at = Column(DateTime, default=datetime.utcnow)


class Loan(Base):
    __tablename__ = "loans"

    id = Column(Integer, primary_key=True, index=True)
    tenant = Column(String(50), nullable=False, index=True)
    name = Column(String(200), nullable=False)
    lender = Column(String(200))
    original_amount = Column(Float, nullable=False, default=0.0)
    interest_rate = Column(Float)
    monthly_installment = Column(Float, nullable=False, default=0.0)
    start_date = Column(Date, nullable=False)
    end_date = Column(Date)
    unit_id = Column(Integer, ForeignKey("units.id"), nullable=True)
    unit_type = Column(String(50), nullable=True)
    notes = Column(Text)
    created_at = Column(DateTime, default=datetime.utcnow)


class Owner(Base):
    __tablename__ = "owners"

    id = Column(Integer, primary_key=True, index=True)
    tenant = Column(String(50), nullable=False, index=True)
    name = Column(String(200), nullable=False)
    email = Column(String(200))
    phone = Column(String(50))
    management_fee_percent = Column(Float, default=20.0)
    auto_send_report = Column(Boolean, default=False)
    notes = Column(Text)
    created_at = Column(DateTime, default=datetime.utcnow)


class MaintenanceIssue(Base):
    __tablename__ = "maintenance_issues"

    id = Column(Integer, primary_key=True, index=True)
    tenant = Column(String(50), nullable=False, index=True)
    unit_id = Column(Integer, ForeignKey("units.id"), nullable=False)
    title = Column(String(200), nullable=False)
    description = Column(Text)
    category = Column(String(50), nullable=False)
    priority = Column(String(20), nullable=False, default="medium")  # low/medium/high/urgent
    status = Column(String(20), nullable=False, default="open")      # open/in_progress/resolved
    reported_by = Column(String(20), default="manager")              # manager/guest/cleaner
    reporter_name = Column(String(100))
    notes = Column(Text)
    booking_id = Column(Integer, ForeignKey("bookings.id"), nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)
    resolved_at = Column(DateTime, nullable=True)

    unit = relationship("Unit")


class MaintenanceSchedule(Base):
    """Recurring maintenance (e.g. yearly disinfection, monthly water-filter cleaning) with reminders."""
    __tablename__ = "maintenance_schedules"

    id = Column(Integer, primary_key=True, index=True)
    tenant = Column(String(50), nullable=False, index=True)
    unit_id = Column(Integer, ForeignKey("units.id"), nullable=True)  # None = all units / general
    title = Column(String(200), nullable=False)
    category = Column(String(50), nullable=False, default="Γενικά")
    description = Column(Text)
    frequency_value = Column(Integer, nullable=False, default=1)
    frequency_unit = Column(String(10), nullable=False, default="month")  # day | week | month | year
    next_due = Column(Date, nullable=False)
    remind_days_before = Column(Integer, default=7)
    assignee = Column(String(200))           # technician / company
    notify_email = Column(String(300))       # extra recipients, comma-separated
    is_active = Column(Boolean, default=True)
    last_reminder_due = Column(Date)         # which due date the last reminder was about
    last_reminder_kind = Column(String(10))  # upcoming | due
    last_reminded_on = Column(Date)
    created_at = Column(DateTime, default=datetime.utcnow)

    unit = relationship("Unit")


class MaintenanceLog(Base):
    """History: each time a recurring maintenance was carried out."""
    __tablename__ = "maintenance_logs"

    id = Column(Integer, primary_key=True, index=True)
    tenant = Column(String(50), nullable=False, index=True)
    schedule_id = Column(Integer, ForeignKey("maintenance_schedules.id"), nullable=False, index=True)
    unit_id = Column(Integer, ForeignKey("units.id"), nullable=True)
    done_date = Column(Date, nullable=False)
    done_by = Column(String(200))
    cost = Column(Float, default=0.0)
    notes = Column(Text)
    expense_id = Column(Integer, ForeignKey("expenses.id"), nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)


class GapAlertTemplate(Base):
    __tablename__ = "gap_alert_templates"

    id = Column(Integer, primary_key=True)
    tenant = Column(String(50), nullable=False, unique=True, index=True)
    template_en = Column(Text)
    template_gr = Column(Text)


class SeasonalRate(Base):
    __tablename__ = "seasonal_rates"

    id = Column(Integer, primary_key=True, index=True)
    tenant = Column(String(50), nullable=False, index=True)
    name = Column(String(200), nullable=False)
    unit_id = Column(Integer, ForeignKey("units.id"), nullable=True)
    unit_type = Column(String(50), nullable=True)
    date_from = Column(Date, nullable=False)
    date_to = Column(Date, nullable=False)
    price_per_night = Column(Float, nullable=False)
    min_stay = Column(Integer, default=1)
    notes = Column(Text)
    created_at = Column(DateTime, default=datetime.utcnow)


class Discount(Base):
    __tablename__ = "discounts"

    id = Column(Integer, primary_key=True, index=True)
    tenant = Column(String(50), nullable=False, index=True)
    name = Column(String(200), nullable=False)
    discount_type = Column(String(20), nullable=False, default="percent")  # percent | fixed
    value = Column(Float, nullable=False, default=0.0)
    condition_type = Column(String(30), nullable=False, default="none")    # none | early_booking | long_stay | last_minute | promo
    condition_value = Column(Integer, nullable=True)                        # days ahead / min nights / days before
    unit_id = Column(Integer, ForeignKey("units.id"), nullable=True)
    unit_type = Column(String(50), nullable=True)
    date_from = Column(Date, nullable=True)
    date_to = Column(Date, nullable=True)
    is_active = Column(Boolean, default=True)
    notes = Column(Text)
    created_at = Column(DateTime, default=datetime.utcnow)


class ChannelRate(Base):
    __tablename__ = "channel_rates"
    id = Column(Integer, primary_key=True, index=True)
    tenant = Column(String(50), nullable=False, index=True)
    unit_id = Column(Integer, ForeignKey("units.id"), nullable=False)
    channel = Column(String(20), nullable=False)  # airbnb | booking | vrbo | direct
    base_price_weekday = Column(Float, nullable=True)
    base_price_weekend = Column(Float, nullable=True)
    cleaning_fee = Column(Float, default=0.0)
    extra_guest_fee = Column(Float, default=0.0)
    extra_guest_after = Column(Integer, default=2)   # charge extra after N guests
    min_stay = Column(Integer, default=1)
    max_stay = Column(Integer, nullable=True)
    weekly_discount_pct = Column(Float, default=0.0)
    monthly_discount_pct = Column(Float, default=0.0)
    notes = Column(Text, nullable=True)
    is_active = Column(Boolean, default=True)
    created_at = Column(DateTime, default=datetime.utcnow)


class TenantSettings(Base):
    __tablename__ = "tenant_settings"

    id = Column(Integer, primary_key=True, index=True)
    tenant = Column(String(50), nullable=False, index=True)
    key = Column(String(100), nullable=False)
    value = Column(Text)


class EmailLog(Base):
    __tablename__ = "email_logs"

    id = Column(Integer, primary_key=True, index=True)
    tenant = Column(String(50), nullable=False, index=True)
    booking_id = Column(Integer, ForeignKey("bookings.id"), nullable=False)
    email_type = Column(String(50), nullable=False)
    to_email = Column(String(200))
    sent_at = Column(DateTime, default=datetime.utcnow)
    success = Column(Boolean, default=True)


class InstallationLicense(Base):
    __tablename__ = 'installation_licenses'

    id = Column(Integer, primary_key=True)
    tenant = Column(String(50), nullable=False, unique=True, index=True)
    license_key = Column(String(100), nullable=False, unique=True)
    generated_at = Column(DateTime, default=datetime.utcnow)
    software_name = Column(String(200), default='Villa Booking Management System')
    software_version = Column(String(20), default='2.0')


class ListingSnapshot(Base):
    __tablename__ = "listing_snapshots"

    id = Column(Integer, primary_key=True, index=True)
    tenant = Column(String(50), nullable=False, index=True)
    run_id = Column(String(40), nullable=False, index=True)
    unit_id = Column(Integer, ForeignKey("units.id"), nullable=False)
    platform = Column(String(20), nullable=False)  # airbnb | booking
    check_in = Column(Date, nullable=False)
    check_out = Column(Date, nullable=False)
    search_location = Column(String(200))
    adults = Column(Integer, default=2)
    rank = Column(Integer, nullable=True)  # None = not found in results
    total_results = Column(Integer, default=0)
    my_price = Column(Float, nullable=True)
    my_rating = Column(Float, nullable=True)
    competitors = Column(Text)  # JSON list of normalized listings
    error = Column(Text, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)


class ListingRecommendation(Base):
    __tablename__ = "listing_recommendations"

    id = Column(Integer, primary_key=True, index=True)
    tenant = Column(String(50), nullable=False, index=True)
    run_id = Column(String(40), nullable=False, index=True)
    unit_id = Column(Integer, ForeignKey("units.id"), nullable=False)
    platform = Column(String(20))
    check_in = Column(Date, nullable=True)
    check_out = Column(Date, nullable=True)
    priority = Column(String(10), default="medium")  # high | medium | low
    category = Column(String(30), default="other")
    title = Column(String(300), nullable=False)
    action = Column(Text)
    suggested_text = Column(Text, nullable=True)
    status = Column(String(20), default="open")  # open | done | ignored
    created_at = Column(DateTime, default=datetime.utcnow)
