from sqlalchemy import Column, Integer, String, Float, Boolean, Date, DateTime, Text, ForeignKey, JSON, LargeBinary, UniqueConstraint
from sqlalchemy.orm import relationship, deferred, backref
from database import Base
from datetime import datetime

ACTIVE_STATUSES = [
    "ΥΠΟΒΟΛΗ ΑΙΤΗΣΗΣ",
    "ΕΓΚΡΙΣΗ - ΠΡΙΝ ΤΟ 1ο ΑΙΤΗΜΑ",
    "ΣΕ 1ο ΑΙΤΗΜΑ ΕΛΕΓΧΟΥ",
    "ΣΕ 2ο ΑΙΤΗΜΑ ΕΛΕΓΧΟΥ",
    "ΕΝΣΤΑΣΗ",
    "ΣΕ ΤΕΛΙΚΟ ΑΙΤΗΜΑ ΕΛΕΓΧΟΥ",
]


class CMUser(Base):
    __tablename__ = "cm_users"

    id = Column(Integer, primary_key=True, index=True)
    username = Column(String(50), unique=True, nullable=False)
    full_name = Column(String(100), nullable=False)
    email = Column(String(200))
    phone = Column(String(50))
    role = Column(String(20), default="agent")  # admin, agent
    password_hash = Column(String(200), nullable=False)
    is_active = Column(Boolean, default=True)
    department = Column(String(40), nullable=True)      # key from departments.py (inbox visibility)
    call_api_key = Column(String(80), nullable=True, index=True)   # personal key for the softphone call-pop script
    created_at = Column(DateTime, default=datetime.utcnow)

    assigned_cases = relationship("CMCase", back_populates="assigned_agent")
    tasks = relationship("CMTask", back_populates="assigned_user")
    messages = relationship("CMMessage", back_populates="user")


class CMCase(Base):
    __tablename__ = "cm_cases"

    id = Column(Integer, primary_key=True, index=True)

    # Client Info
    client_name = Column(String(200), nullable=False)
    phone = Column(String(50))
    email = Column(String(200))
    afm = Column(String(20), index=True)
    accountant = Column(String(200))
    sale_date = Column(Date)

    # Program Info
    service_type = Column(String(200))
    status = Column(String(100), default="ΕΝΑΡΞΗ / ΑΠΟΔΟΣΗ ΑΦΜ")
    status_category = Column(String(50))
    program_category = Column(String(50), default='ΕΣΠΑ')
    status_changed_at = Column(DateTime)

    # Investment/Grant Info
    approved_budget = Column(Float, default=0)
    subsidy_percent = Column(Float, default=0)
    project_deadline = Column(Date)
    approval_date = Column(Date)
    follow_up_date = Column(Date)
    dypa_start_date = Column(Date)

    # Fees agreed
    agreed_fee_application = Column(Float, default=0)
    agreed_fee_implementation = Column(Float, default=0)

    # Amount paid
    total_paid = Column(Float, default=0)

    # Assignment
    assigned_agent_id = Column(Integer, ForeignKey("cm_users.id"), nullable=True)

    # Drive
    drive_folder_url = Column(String(500))

    # Client Portal
    portal_active = Column(Boolean, default=False)
    share_token = Column(String(36), unique=True, index=True)
    portal_visit_count = Column(Integer, default=0)
    portal_last_visit_at = Column(DateTime, nullable=True)
    portal_nps_score = Column(Integer, nullable=True)
    portal_nps_at = Column(DateTime, nullable=True)
    portal_review_clicked = Column(Boolean, default=False)
    portal_notified_at = Column(DateTime, nullable=True)

    # LOGISTIS Portal integration
    portal_case_number = Column(Integer, nullable=True, index=True)

    # Metadata
    sheet_import_ref = Column(String(200))
    risk_score = Column(Integer, default=0)
    notes = Column(Text)
    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow)

    # Finance intake tracking
    finance_sent_at = Column(DateTime, nullable=True)
    finance_amount_sent = Column(Float, nullable=True)

    # Relationships
    assigned_agent = relationship("CMUser", back_populates="assigned_cases")
    tasks = relationship("CMTask", back_populates="case", cascade="all, delete-orphan")
    payments = relationship("CMPayment", back_populates="case", cascade="all, delete-orphan")
    messages = relationship("CMMessage", back_populates="case", cascade="all, delete-orphan")
    documents = relationship("CMDocument", back_populates="case", cascade="all, delete-orphan")
    notification_logs = relationship("CMNotificationLog", back_populates="case", cascade="all, delete-orphan")
    budget_categories = relationship("CMBudgetCategory", back_populates="case", cascade="all, delete-orphan")
    pending_items = relationship("CMCasePendingItem", back_populates="case", cascade="all, delete-orphan", order_by="CMCasePendingItem.sort_order")
    modifications = relationship("CMCaseModification", back_populates="case", cascade="all, delete-orphan", order_by="CMCaseModification.modification_date")
    payment_logs = relationship("CMPaymentLog", back_populates="case", cascade="all, delete-orphan", order_by="CMPaymentLog.log_date")
    status_history = relationship("CMCaseStatusHistory", back_populates="case", cascade="all, delete-orphan", order_by="CMCaseStatusHistory.changed_at")
    dypa_hiring = relationship("CMCaseDypaHiring", back_populates="case", uselist=False, cascade="all, delete-orphan")


class CMCaseStatusHistory(Base):
    __tablename__ = "cm_case_status_history"

    id = Column(Integer, primary_key=True, index=True)
    case_id = Column(Integer, ForeignKey("cm_cases.id"), nullable=False)
    from_status = Column(String(100))
    to_status = Column(String(100), nullable=False)
    changed_at = Column(DateTime, default=datetime.utcnow)
    changed_by = Column(String(100))

    case = relationship("CMCase", back_populates="status_history")


class CMTask(Base):
    __tablename__ = "cm_tasks"

    id = Column(Integer, primary_key=True, index=True)
    case_id = Column(Integer, ForeignKey("cm_cases.id"), nullable=False)

    title = Column(String(300), nullable=False)
    description = Column(Text)
    status = Column(String(30), default="pending")
    priority = Column(String(20), default="normal")

    assigned_to = Column(Integer, ForeignKey("cm_users.id"), nullable=True)
    due_date = Column(Date)
    completed_at = Column(DateTime)
    notes = Column(Text)

    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow)

    case = relationship("CMCase", back_populates="tasks")
    assigned_user = relationship("CMUser", back_populates="tasks")


class CMPayment(Base):
    __tablename__ = "cm_payments"

    id = Column(Integer, primary_key=True, index=True)
    case_id = Column(Integer, ForeignKey("cm_cases.id"), nullable=False)

    amount = Column(Float, nullable=False)
    payment_date = Column(Date)
    payment_type = Column(String(50), default="partial")
    description = Column(Text)

    created_at = Column(DateTime, default=datetime.utcnow)

    case = relationship("CMCase", back_populates="payments")


class CMMessage(Base):
    __tablename__ = "cm_messages"

    id = Column(Integer, primary_key=True, index=True)
    case_id = Column(Integer, ForeignKey("cm_cases.id"), nullable=False)
    user_id = Column(Integer, ForeignKey("cm_users.id"), nullable=True)

    content = Column(Text, nullable=False)
    is_internal = Column(Boolean, default=True)
    sent_by_client = Column(Boolean, default=False)
    author_name = Column(String(100))

    created_at = Column(DateTime, default=datetime.utcnow)

    case = relationship("CMCase", back_populates="messages")
    user = relationship("CMUser", back_populates="messages")


class CMDocument(Base):
    __tablename__ = "cm_documents"

    id = Column(Integer, primary_key=True, index=True)
    case_id = Column(Integer, ForeignKey("cm_cases.id"), nullable=False)

    name = Column(String(300), nullable=False)
    document_type = Column(String(100))
    status = Column(String(30), default="pending")
    uploaded_by = Column(String(100))
    uploaded_by_client = Column(Boolean, default=False)
    notes = Column(Text)
    file_url = Column(String(500))
    file_data = deferred(Column(LargeBinary, nullable=True))
    mime_type = Column(String(100), nullable=True)
    drive_file_id = Column(String(200), nullable=True)
    upload_source = Column(String(50), nullable=True)  # 'consultant' | 'portal_general' | 'portal_pending_item'
    portal_visible = Column(Boolean, default=False, nullable=True)  # consultant docs visible in client portal

    created_at = Column(DateTime, default=datetime.utcnow)

    case = relationship("CMCase", back_populates="documents")


class CMNotificationLog(Base):
    __tablename__ = "cm_notification_logs"

    id = Column(Integer, primary_key=True, index=True)
    case_id = Column(Integer, ForeignKey("cm_cases.id"), nullable=True)

    notification_type = Column(String(50))
    recipient_name = Column(String(200))
    recipient_contact = Column(String(200))
    subject = Column(String(300))
    content = Column(Text)
    status = Column(String(30), default="sent")
    sent_by = Column(String(100))

    created_at = Column(DateTime, default=datetime.utcnow)

    case = relationship("CMCase", back_populates="notification_logs")


class CMBudgetCategory(Base):
    __tablename__ = "cm_budget_categories"

    id = Column(Integer, primary_key=True, index=True)
    case_id = Column(Integer, ForeignKey("cm_cases.id"), nullable=False)

    category_name = Column(String(200), nullable=False)
    approved_amount = Column(Float, default=0)
    percent_of_budget = Column(Float, default=0)
    certified_request1 = Column(Float, default=0)
    certified_request2 = Column(Float, default=0)
    certified_final = Column(Float, default=0)
    notes = Column(Text)

    case = relationship("CMCase", back_populates="budget_categories")


class CMNotificationTemplate(Base):
    __tablename__ = "cm_notification_templates"
    id = Column(Integer, primary_key=True, index=True)
    key = Column(String(100), unique=True, nullable=False)
    label = Column(String(200), nullable=False)
    subject = Column(String(300))
    content = Column(Text, nullable=False)
    notification_type = Column(String(20), default='both')
    is_active = Column(Boolean, default=True)
    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow)


class CMStatusSLA(Base):
    __tablename__ = "cm_status_sla"
    id = Column(Integer, primary_key=True, index=True)
    status = Column(String(100), unique=True, nullable=False)
    sla_days = Column(Integer, default=14)
    notification_message = Column(Text, nullable=True)
    updated_at = Column(DateTime, default=datetime.utcnow)


class CMPipelineConfig(Base):
    __tablename__ = "cm_pipeline_configs"
    id = Column(Integer, primary_key=True, index=True)
    program_category = Column(String(50), unique=True, nullable=False)
    phases_json = Column(Text, nullable=False)
    extra_statuses_json = Column(Text, default="[]")
    status_descriptions_json = Column(Text, default="{}")
    updated_at = Column(DateTime, default=datetime.utcnow)


class CMPendingItemTemplate(Base):
    __tablename__ = "cm_pending_item_templates"
    id = Column(Integer, primary_key=True, index=True)
    program_category = Column(String(100), nullable=False)
    item_text = Column(String(2000), nullable=False)
    sort_order = Column(Integer, default=0)
    created_at = Column(DateTime, default=datetime.utcnow)


class CMCasePendingItem(Base):
    __tablename__ = "cm_case_pending_items"
    id = Column(Integer, primary_key=True, index=True)
    case_id = Column(Integer, ForeignKey("cm_cases.id"), nullable=False)
    item_text = Column(String(2000), nullable=False)
    comment = Column(Text)
    sort_order = Column(Integer, default=0)
    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow)
    case = relationship("CMCase", back_populates="pending_items")


class CMWorkList(Base):
    __tablename__ = "cm_work_lists"
    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(200), nullable=False)
    description = Column(Text, nullable=True)
    programs = Column(JSON, default=list)
    service_types = Column(JSON, default=list)
    statuses = Column(JSON, default=list)
    min_days_in_status = Column(Integer, nullable=True)
    max_days_in_status = Column(Integer, nullable=True)
    sort_order = Column(Integer, default=0)
    created_by_id = Column(Integer, ForeignKey("cm_users.id"), nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow)


class CMCaseModification(Base):
    __tablename__ = "cm_case_modifications"
    id = Column(Integer, primary_key=True, index=True)
    case_id = Column(Integer, ForeignKey("cm_cases.id"), nullable=False)
    modification_date = Column(Date, nullable=False)
    title = Column(String(300), nullable=False)
    justification = Column(Text, nullable=True)
    approval_date = Column(Date, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow)
    case = relationship("CMCase", back_populates="modifications")


class CMPortalFile(Base):
    __tablename__ = "cm_portal_files"

    id = Column(Integer, primary_key=True, index=True)
    # Shared per service type — not tied to a specific case
    service_type = Column(String(200), nullable=False, index=True)

    original_filename = Column(String(300), nullable=False)
    mime_type = Column(String(100), nullable=False)
    file_size = Column(Integer, nullable=False)
    file_data = Column(LargeBinary, nullable=True)
    drive_file_id = Column(String(200), nullable=True)

    client_description = Column(String(500), nullable=False)
    client_instructions = Column(Text, nullable=True)
    internal_notes = Column(Text, nullable=True)

    uploaded_at = Column(DateTime, default=datetime.utcnow)


class CMPaymentLog(Base):
    """Tracks every change to total_paid (from Google Sheets sync)."""
    __tablename__ = "cm_payment_logs"

    id = Column(Integer, primary_key=True, index=True)
    case_id = Column(Integer, ForeignKey("cm_cases.id"), nullable=False)
    log_date = Column(DateTime, default=datetime.utcnow, index=True)
    previous_total = Column(Float, nullable=False, default=0)
    new_total = Column(Float, nullable=False)
    delta = Column(Float, nullable=False)          # new_total - previous_total
    source = Column(String(50), default="sheet_import")

    case = relationship("CMCase", back_populates="payment_logs")


class CMBackupLog(Base):
    __tablename__ = "cm_backup_logs"
    id = Column(Integer, primary_key=True)
    created_at = Column(DateTime, default=datetime.utcnow)
    status = Column(String(20))          # "success" | "failed"
    trigger = Column(String(20))         # "auto" | "manual"
    destination = Column(String(20))     # "db" | "export"
    file_name = Column(String(300))
    size_bytes = Column(Integer)
    error_message = Column(Text)
    json_data = Column(Text)             # actual backup JSON stored in DB
    drive_file_id = Column(String(200))  # Google Drive file ID if uploaded


class CMStatusNotificationConfig(Base):
    __tablename__ = "cm_status_notification_configs"
    id = Column(Integer, primary_key=True)
    status = Column(String(100), unique=True, nullable=False)
    enabled = Column(Boolean, default=False)


class CMCaseAnakainizw(Base):
    """Extra data specific to ΑΝΑΚΑΙΝΙΖΩ program cases."""
    __tablename__ = "cm_case_anakainizw"
    id = Column(Integer, primary_key=True)
    case_id = Column(Integer, ForeignKey("cm_cases.id"), unique=True, nullable=False)

    # Property details
    property_sqm = Column(Float, nullable=True)
    property_prefecture = Column(String(200), nullable=True)
    property_address = Column(String(500), nullable=True)
    property_type = Column(String(100), nullable=True)       # Τύπος Κατοικίας
    property_age = Column(String(100), nullable=True)        # Παλαιότητα Κατοικίας
    property_usage = Column(String(50), nullable=True)       # ΚΕΝΟ/ΜΙΣΘΩΜΕΝΟ/ΙΔΙΟΚΑΤΟΙΚΗΣΗ
    renovation_works = Column(String(500), nullable=True)    # Εργασίες Ανακαίνισης
    legality = Column(String(200), nullable=True)            # Νομιμότητα Ακινήτου

    cooperating_engineer = Column(String(200), nullable=True)
    subsidy_percent = Column(Float, default=70)              # 70 or 90

    energy_works_budget = Column(Float, default=0)           # >=20% of total
    general_works_budget = Column(Float, default=0)          # remainder

    # Household type & income criteria
    household_type = Column(String(50), nullable=True)       # άγαμος/ζευγάρι
    num_children = Column(Integer, default=0)

    # Legacy single booleans (kept for compat)
    is_single_parent = Column(Boolean, default=False)
    is_three_children = Column(Boolean, default=False)

    # Subsidy increase flags
    boost_island = Column(Boolean, default=False)            # Νησί/ορεινά
    boost_single_parent = Column(Boolean, default=False)     # Μονογονεική
    boost_three_children = Column(Boolean, default=False)    # Τρίτεκνη
    boost_large_family = Column(Boolean, default=False)      # Πολύτεκνη
    boost_youth = Column(Boolean, default=False)             # Νέοι 25-35

    # Document checklist (from Google Sheet)
    doc_title_deed = Column(Boolean, default=False)          # *ΤΙΤΛΟΣ
    doc_e9 = Column(Boolean, default=False)                  # *Ε9
    doc_permit = Column(Boolean, default=False)              # *ΑΔΕΙΑ
    doc_legalization = Column(Boolean, default=False)        # *ΤΑΚΤ.ΑΥΘ.
    doc_plans = Column(Boolean, default=False)               # *ΣΧΕΔΙΑ
    doc_e1 = Column(Boolean, default=False)                  # Ε1
    doc_tax_clearance = Column(Boolean, default=False)       # ΕΚΚΑΘ
    doc_e2 = Column(Boolean, default=False)                  # Ε2

    # Per-doc extras: JSON {"doc_title_deed": {"not_needed": false, "notes": ""}, ...}
    doc_extras = Column(Text, nullable=True)

    # ΑΜΕΑ boost
    boost_disability = Column(Boolean, default=False)

    actual_income = Column(Float, nullable=True)
    budget_items = Column(Text, nullable=True)     # JSON {category_key: amount}
    advisor_checks = Column(Text, nullable=True)   # JSON {check_key: {status, comment}}

    inspection_fee_paid = Column(Boolean, default=False)
    inspection_fee_paid_at = Column(DateTime, nullable=True)

    # Client intake form submitted via portal
    client_intake_submitted_at = Column(Text, nullable=True)  # ISO timestamp string
    client_intake_data = Column(Text, nullable=True)           # JSON snapshot of submitted values

    updated_at = Column(DateTime, default=datetime.utcnow)

    case = relationship("CMCase", backref=backref("anakainizw_data", cascade="all, delete-orphan", uselist=False))


class CMFinanceSyncServiceType(Base):
    """Allowlist of service types that the finance sync is permitted to import."""
    __tablename__ = "cm_finance_sync_service_types"
    id = Column(Integer, primary_key=True)
    service_type = Column(String(200), unique=True, nullable=False)
    enabled = Column(Boolean, default=False, nullable=False)
    discovered_at = Column(DateTime, default=datetime.utcnow)


class CMPortalAssignment(Base):
    """Incoming 'case.created' assignments from the LOGISTIS Accountant Portal,
    awaiting manual acceptance by a case-management agent."""
    __tablename__ = "cm_portal_assignments"

    id = Column(Integer, primary_key=True)
    case_number = Column(Integer, nullable=False, index=True)
    afm = Column(String(20))
    onomasia = Column(String(200))
    phone = Column(String(50))
    email = Column(String(200))
    accountant_office = Column(String(200))
    case_type = Column(String(200))
    description = Column(Text)
    priority = Column(String(50))
    program_title = Column(String(200))

    status = Column(String(20), default="pending")  # pending | accepted | dismissed
    cm_case_id = Column(Integer, ForeignKey("cm_cases.id"), nullable=True)
    cm_lead_id = Column(Integer, ForeignKey("cm_leads.id"), nullable=True)

    # ΓΕΜΗ: ΕΡΜΗΣ conversation already completed upstream → don't re-run/re-Viber
    ermis_completed = Column(Boolean, default=False)
    program_exact_title = Column(String(300))

    created_at = Column(DateTime, default=datetime.utcnow)
    resolved_at = Column(DateTime, nullable=True)


class CMPortalAssignmentRequest(Base):
    """Outgoing request from a CM agent asking the LOGISTIS Accountant Portal
    to route a specific client/program assignment to the Case Management app."""
    __tablename__ = "cm_portal_assignment_requests"

    id = Column(Integer, primary_key=True)
    email = Column(String(200), nullable=False)
    program = Column(String(100), nullable=False)
    note = Column(Text, nullable=True)
    requested_by = Column(String(100))

    status = Column(String(20), default="sent")  # sent | failed | fulfilled
    portal_response = Column(Text, nullable=True)
    case_number = Column(Integer, nullable=True)  # filled in once LOGISTIS links a case via requestRef
    cm_assignment_id = Column(Integer, ForeignKey("cm_portal_assignments.id"), nullable=True)

    created_at = Column(DateTime, default=datetime.utcnow)


KLADOS_OPTIONS = ["ΕΜΠΟΡΙΟ", "ΥΠΗΡΕΣΙΕΣ", "ΤΟΥΡΙΣΜΟΣ", "ΜΕΤΑΠΟΙΗΣΗ", "ΕΣΤΙΑΣΗ", "ΑΓΡΟΤΙΚΑ"]


class CMBusinessProfile(Base):
    """Cached LOGISTIS/ΑΑΔΕ business profile for a given AFM. Looked up at
    most once per AFM (cached here) — case.created webhooks and the outbound
    POST /api/external/businesses lookup both populate/reuse this record."""
    __tablename__ = "cm_business_profiles"

    id = Column(Integer, primary_key=True)
    afm = Column(String(20), nullable=False, unique=True, index=True)
    onomasia = Column(String(200))
    commercial_title = Column(String(200))
    legal_status_descr = Column(String(200))
    regdate = Column(Date, nullable=True)  # ημ. έναρξης
    doy = Column(String(50))
    doy_descr = Column(String(200))
    postal_address = Column(String(200))
    postal_address_no = Column(String(20))
    postal_zip_code = Column(String(20))
    postal_area_description = Column(String(200))
    perifereia = Column(String(100))
    klados = Column(String(50))  # one of KLADOS_OPTIONS

    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)

    activities = relationship("CMBusinessActivity", back_populates="business", cascade="all, delete-orphan")
    matched_programs = relationship("CMBusinessMatchedProgram", back_populates="business", cascade="all, delete-orphan")


class CMBusinessActivity(Base):
    """One ΚΑΔ row (firmActCode/firmActDescr/firmActKind) for a business profile."""
    __tablename__ = "cm_business_activities"

    id = Column(Integer, primary_key=True)
    business_id = Column(Integer, ForeignKey("cm_business_profiles.id"), nullable=False, index=True)
    firm_act_code = Column(String(20))
    firm_act_descr = Column(String(300))
    firm_act_kind = Column(String(50))

    business = relationship("CMBusinessProfile", back_populates="activities")


class CMBusinessMatchedProgram(Base):
    """A program LOGISTIS matched against this business (REJECTED ones excluded upstream)."""
    __tablename__ = "cm_business_matched_programs"

    id = Column(Integer, primary_key=True)
    business_id = Column(Integer, ForeignKey("cm_business_profiles.id"), nullable=False, index=True)
    title = Column(String(300))
    status = Column(String(50))

    business = relationship("CMBusinessProfile", back_populates="matched_programs")


# ── Leads ──────────────────────────────────────────────────────────────────────────
# Prospective clients collected via per-program Google Sheets, screened by the
# ΕΡΜΗΣ AI assistant (hosted in the LOGISTIS app), and converted into CMCase
# records once they become deals.

LEAD_STATUSES = ["NEW LEAD", "WORKED", "CALL", "HOT", "ACTIVE", "DEAL", "CANCEL"]


class CMWebhookSource(Base):
    """A website form that pushes leads via webhook.

    Each source has a unique token embedded in the URL
    (POST /api/webhook/lead/<token>).  field_map maps incoming JSON keys
    to lead fields; program_map maps a form value to a CM program category.
    """
    __tablename__ = "cm_webhook_sources"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(200), nullable=False)          # human label, e.g. "Website ΕΣΠΑ Form"
    token = Column(String(64), unique=True, index=True, nullable=False)

    # Default program when none is detected from the payload
    default_program = Column(String(100), nullable=True)
    # Default program title (specific program name) applied when payload has none
    default_program_title = Column(String(300), nullable=True)

    # JSON map: incoming_field_name → lead field
    # Recognised lead fields: name, phone, phone2, email, afm, notes, service_type
    # Special target keys: "program" (triggers program detection)
    field_map = Column(JSON, nullable=True)

    # JSON map: form value (lowercased) → CM program category
    # e.g. {"εσπα": "ΕΣΠΑ", "μικροπιστωσεις": "ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ"}
    program_map = Column(JSON, nullable=True)

    # JSON map: campaign-name keyword → specific program title
    # e.g. {"leader πελλας": "LEADER ΠΕΛΛΑΣ"}.  Matched (accent/case-insensitive,
    # contains) against the campaign_name sent in the payload; longest keyword wins.
    campaign_map = Column(JSON, nullable=True)
    # Run weighted round-robin assignment rules on new leads from this source
    auto_assign = Column(Boolean, default=False)
    # Lead.source label override (e.g. "Meta Ads"); default is "website:<name>"
    source_label = Column(String(60), nullable=True)

    enabled = Column(Boolean, default=True)
    notes = Column(Text, nullable=True)

    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)


class CMWebhookLog(Base):
    """Records of the last received payloads per webhook source — for debugging field mapping."""
    __tablename__ = "cm_webhook_logs"

    id = Column(Integer, primary_key=True, index=True)
    source_id = Column(Integer, ForeignKey("cm_webhook_sources.id", ondelete="CASCADE"), nullable=False, index=True)
    content_type = Column(String(200), nullable=True)
    raw_payload = Column(JSON, nullable=True)    # what the form actually sent
    mapped_fields = Column(JSON, nullable=True)  # what we derived from it
    lead_created = Column(Boolean, default=False)
    lead_id = Column(Integer, nullable=True)
    skip_reason = Column(String(100), nullable=True)
    received_at = Column(DateTime, default=datetime.utcnow)


class CMLead(Base):
    __tablename__ = "cm_leads"

    id = Column(Integer, primary_key=True, index=True)

    # Contact / business
    name = Column(String(200))
    phone = Column(String(50))
    phone2 = Column(String(50))
    email = Column(String(200))
    afm = Column(String(20), index=True)

    # Program / commercial
    program = Column(String(100))          # ΜΙΚΡΟΠΙΣΤΩΣΕΙΣ | ΔΥΠΑ | ΕΣΠΑ | ΑΝΑΚΑΙΝΙΖΩ (category)
    program_title = Column(String(300))    # exact program title (ΓΕΜΗ: dedup key ΑΦΜ+program)
    service_type = Column(String(150))
    total_amount = Column(Float, default=0)

    # Pipeline
    status = Column(String(30), default="NEW LEAD", index=True)  # LEAD_STATUSES
    assigned_agent_id = Column(Integer, ForeignKey("cm_users.id"), nullable=True)
    assigned_name = Column(String(150))    # raw consultant name from the sheet (free text)
    source = Column(String(200))
    notes = Column(Text)
    next_call_date = Column(Date, nullable=True)

    # Case linkage (once converted)
    linked_case_id = Column(Integer, ForeignKey("cm_cases.id"), nullable=True)

    # LOGISTIS portal linkage (when the lead originates from an accepted assignment)
    portal_case_number = Column(Integer, nullable=True)
    portal_case_link = Column(String(500))

    # ΕΡΜΗΣ AI pre-screening
    ermis_token = Column(String(100), index=True)
    ermis_chat_url = Column(String(500))
    ermis_status = Column(String(30))       # starting | in_progress | eligible | ineligible | error
    ermis_transcript = Column(Text)         # JSON-encoded list of {role,text,ts}
    ermis_error = Column(String(500))       # last failure reason (when ermis_status == error)
    ermis_started_at = Column(DateTime, nullable=True)
    ermis_completed_at = Column(DateTime, nullable=True)

    # Self-service onboarding (AFM collection + ΕΡΜΗΣ trigger via public link)
    onboard_token = Column(String(36), unique=True, index=True, nullable=True)

    # Google Sheets sync
    sheet_config_id = Column(Integer, ForeignKey("cm_lead_sheet_configs.id"), nullable=True)
    sheet_row_num = Column(Integer, nullable=True)          # watermark within its sheet
    sheet_import_ref = Column(String(200), index=True)      # dedup guard, e.g. "<spreadsheet_id>:<row>"

    # Program-specific columns that vary per sheet, kept schema-free
    program_fields = Column(JSON, nullable=True)

    # Finance intake tracking
    finance_sent_at = Column(DateTime, nullable=True)
    finance_amount_sent = Column(Float, nullable=True)

    # Auto-assignment
    auto_assigned_at = Column(DateTime, nullable=True)

    # Lead scoring (0-100, refreshed by a background job) and automated follow-up sequence
    score = Column(Integer, nullable=True, index=True)
    score_info = Column(Text, nullable=True)              # human-readable breakdown of the score
    followup_step = Column(Integer, default=0)            # follow-ups already sent (0-3)
    followup_last_at = Column(DateTime, nullable=True)
    do_not_contact = Column(Boolean, default=False)       # client opted out of automated messages
    last_inbound_at = Column(DateTime, nullable=True)     # last time the client wrote to us (Viber/email)

    # Accountant office that referred this lead via LOGISTIS (null = direct client)
    accountant_office = Column(String(200), nullable=True)

    # Deferred ΕΡΜΗΣ link send: channel to use once business_ready confirms eligibility
    ermis_pending_link_channel = Column(String(10), nullable=True)
    ermis_pending_actor = Column(String(100), nullable=True)

    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)

    assigned_agent = relationship("CMUser", foreign_keys=[assigned_agent_id])
    comments = relationship("CMLeadComment", back_populates="lead", cascade="all, delete-orphan")
    notification_logs = relationship("CMLeadNotificationLog", backref="lead", cascade="all, delete-orphan", foreign_keys="CMLeadNotificationLog.lead_id")


class CMLeadComment(Base):
    __tablename__ = "cm_lead_comments"

    id = Column(Integer, primary_key=True, index=True)
    lead_id = Column(Integer, ForeignKey("cm_leads.id"), nullable=False, index=True)
    user_id = Column(Integer, ForeignKey("cm_users.id"), nullable=True)

    content = Column(Text, nullable=False)   # raw markup (**bold**, [c=#hex]…[/c]), rendered client-side
    author_name = Column(String(100))
    edited = Column(Boolean, default=False)

    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)

    lead = relationship("CMLead", back_populates="comments")


class CMLeadSheetConfig(Base):
    """Per-program Google Sheet source config. DB-driven so staff can re-map
    columns when a sheet layout changes without a redeploy."""
    __tablename__ = "cm_lead_sheet_configs"

    id = Column(Integer, primary_key=True, index=True)
    program = Column(String(100), unique=True, nullable=False)  # one config per program
    spreadsheet_id = Column(String(200))
    sheet_tab = Column(String(100))
    header_row = Column(Integer, default=1)

    # logical field -> column letter/index (e.g. {"name": "B", "phone": "C"})
    column_map = Column(JSON, nullable=True)
    # program-specific header -> {"key": <program_fields key>, "label": <display>}
    program_field_map = Column(JSON, nullable=True)

    enabled = Column(Boolean, default=True)
    last_sync_at = Column(DateTime, nullable=True)
    last_row_num = Column(Integer, default=0)   # highest row imported so far (watermark)

    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)


class CMLeadNotificationLog(Base):
    """Audit trail of ΕΡΜΗΣ-link / outreach sends to a lead — prevents duplicate
    sends and mirrors CMNotificationLog (which is case-bound)."""
    __tablename__ = "cm_lead_notification_logs"

    id = Column(Integer, primary_key=True, index=True)
    lead_id = Column(Integer, ForeignKey("cm_leads.id"), nullable=True, index=True)

    notification_type = Column(String(50))   # viber | email | ermis_link
    recipient_name = Column(String(200))
    recipient_contact = Column(String(200))
    subject = Column(String(300))
    content = Column(Text)
    status = Column(String(30), default="sent")
    sent_by = Column(String(100))

    created_at = Column(DateTime, default=datetime.utcnow)


class CMCaseDypaHiring(Base):
    """Extra tracking data for ΔΥΠΑ-ΠΡΟΣΛΗΨΗΣ program cases.
    Tracks bi-monthly payment requests submitted vs periods paid by DYPA."""
    __tablename__ = "cm_case_dypa_hiring"

    id = Column(Integer, primary_key=True)
    case_id = Column(Integer, ForeignKey("cm_cases.id"), unique=True, nullable=False)

    program_duration_months = Column(Integer, default=12)   # 12 or 18
    hiring_date = Column(Date, nullable=True)               # date employee was hired
    requests_submitted = Column(Integer, default=0)         # how many bi-monthly requests submitted
    periods_paid = Column(Integer, default=0)               # how many bi-monthly periods paid by DYPA
    notes = Column(Text, nullable=True)

    # ΑΠΔ requests to the accountant
    employee_name = Column(String(300), nullable=True)      # hired employee(s)
    accountant_name = Column(String(200), nullable=True)
    accountant_email = Column(String(200), nullable=True)
    auto_apd = Column(Boolean, default=True)                 # per-case switch (global switch also needed)

    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow)

    case = relationship("CMCase", back_populates="dypa_hiring")


class CMDypaApdRequest(Base):
    """One request per bi-monthly period for the accountant's analytic ΑΠΔ + submission receipts."""
    __tablename__ = "cm_dypa_apd_requests"
    __table_args__ = (UniqueConstraint("case_id", "period_no", name="uq_dypa_apd_case_period"),)

    id = Column(Integer, primary_key=True)
    case_id = Column(Integer, ForeignKey("cm_cases.id"), nullable=False, index=True)
    period_no = Column(Integer, nullable=False)
    status = Column(String(20), default="pending")           # pending | received
    first_sent_at = Column(DateTime, nullable=True)
    last_sent_at = Column(DateTime, nullable=True)
    send_count = Column(Integer, default=0)
    received_at = Column(DateTime, nullable=True)
    received_via = Column(String(20), nullable=True)         # upload | manual
    created_at = Column(DateTime, default=datetime.utcnow)


class FinancePayment(Base):
    """Payment records pushed from the iMentor Finance app."""
    __tablename__ = "finance_payments"

    id           = Column(Integer, primary_key=True)
    external_id  = Column(String(200), unique=True, nullable=False, index=True)
    case_id      = Column(Integer, ForeignKey("cm_cases.id"), nullable=True, index=True)
    afm          = Column(String(20), index=True)
    onomasia     = Column(String(300), nullable=True)
    amount_cents = Column(Integer, nullable=False)   # amount in euro-cents
    invoice_number = Column(String(100), nullable=True)
    service      = Column(String(100), nullable=True)
    category     = Column(String(50), nullable=True)
    payment_date = Column(Date, nullable=True)
    accountant   = Column(String(100), nullable=True)

    created_at   = Column(DateTime, default=datetime.utcnow)


class CMMetaPageConfig(Base):
    """Meta Lead Ads — one row per connected Facebook Page."""
    __tablename__ = "cm_meta_page_configs"

    id                    = Column(Integer, primary_key=True)
    page_id               = Column(String(50), nullable=False, index=True)
    page_name             = Column(String(200), nullable=True)
    page_access_token     = Column(Text, nullable=False)
    verify_token          = Column(String(200), nullable=False)
    default_program       = Column(String(100), nullable=True)
    default_program_title = Column(String(300), nullable=True)
    assigned_agent_id     = Column(Integer, ForeignKey("cm_users.id"), nullable=True)
    enabled               = Column(Boolean, default=True)
    created_at            = Column(DateTime, default=datetime.utcnow)

    assigned_agent = relationship("CMUser", foreign_keys=[assigned_agent_id])


class CMMessageTemplate(Base):
    """Editable message templates used in the Leads send modal."""
    __tablename__ = "cm_message_templates"

    id         = Column(Integer, primary_key=True)
    label      = Column(String(100), nullable=False)
    text       = Column(Text, nullable=False)
    programs   = Column(JSON, nullable=True)   # list of program keys; null = show for all
    sort_order = Column(Integer, default=0)
    enabled    = Column(Boolean, default=True)
    created_at = Column(DateTime, default=datetime.utcnow)


class CMMetaLeadLog(Base):
    """Log of every Meta leadgen event we received."""
    __tablename__ = "cm_meta_lead_logs"

    id            = Column(Integer, primary_key=True)
    page_id       = Column(String(50), nullable=True)
    form_id       = Column(String(50), nullable=True)
    leadgen_id    = Column(String(50), nullable=False, unique=True, index=True)
    ad_name       = Column(String(300), nullable=True)
    campaign_name = Column(String(300), nullable=True)
    raw_payload   = Column(JSON, nullable=True)
    field_data    = Column(JSON, nullable=True)
    lead_id       = Column(Integer, ForeignKey("cm_leads.id"), nullable=True)
    status        = Column(String(30), nullable=True)   # ok | fetch_error | no_contact
    error         = Column(Text, nullable=True)
    created_at    = Column(DateTime, default=datetime.utcnow)


# ── Document Library ───────────────────────────────────────────────────────────

REQUIREMENT_TYPES = [
    "ΥΠΟΧΡΕΩΤΙΚΟ",
    "ΥΠΟ_ΠΡΟΫΠΟΘΕΣΗ",
    "ΕΝΑΛΛΑΚΤΙΚΑ",
    "ΓΙΑ_ΒΑΘΜΟΛΟΓΗΣΗ",
    "ΠΡΟΑΙΡΕΤΙΚΟ",
]

GROUP_NAMES = {
    "G01": "Νομιμοποίηση & Εκπροσώπηση",
    "G02": "Φορολογικά & Οικονομικά",
    "G03": "Προσωπικό & ΜΜΕ",
    "G04": "Υπεύθυνες Δηλώσεις",
    "G05": "Αδειοδότηση & Συμμόρφωση",
    "G06": "Χρηματοδοτική Επάρκεια",
    "G07": "Εμπειρία & Σπουδές",
    "G08": "Καινοτομία & Βαθμολόγηση",
    "G09": "Μελέτες & Συνοδευτικά",
}


class CMDocSet(Base):
    """A named collection of required documents for a program/applicant type."""
    __tablename__ = "cm_doc_sets"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(300), nullable=False)
    program_category = Column(String(50))   # ΕΣΠΑ, LEADER, ΔΥΠΑ, ...
    program_title = Column(String(200))     # e.g. "Καινοτομώ στην Κρήτη"
    applicant_type = Column(String(30))     # new_business | existing_business | both
    legal_form = Column(String(100))        # Ατομική | ΟΕ/ΕΕ/ΙΚΕ/ΕΠΕ | ΑΕ | ΚοινΣΕπ | NULL=all
    description = Column(Text)
    is_active = Column(Boolean, default=True)
    sort_order = Column(Integer, default=0)
    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow)

    items = relationship(
        "CMDocSetItem", back_populates="doc_set",
        cascade="all, delete-orphan",
        order_by="CMDocSetItem.sort_order",
    )


class CMDocSetItem(Base):
    """One required document entry inside a CMDocSet."""
    __tablename__ = "cm_doc_set_items"

    id = Column(Integer, primary_key=True, index=True)
    set_id = Column(Integer, ForeignKey("cm_doc_sets.id"), nullable=False, index=True)

    item_code = Column(String(20))          # e.g. NEW-01, EXI-05
    opske_code = Column(String(20))         # e.g. 02.02, 09.04
    group_code = Column(String(5))          # G01 … G09
    group_name = Column(String(100))

    title = Column(String(300), nullable=False)
    description = Column(Text)              # full client-facing instructions
    requirement_type = Column(String(30), default="ΥΠΟΧΡΕΩΤΙΚΟ")
    condition_notes = Column(Text)          # when this applies (for conditional items)
    source_page = Column(String(50))        # reference to official source page
    applicable_legal_forms = Column(String(200))  # NULL=all | "Ατομική" | "ΟΕ/ΕΕ/ΙΚΕ/ΕΠΕ" | "ΑΕ" | "ΚοινΣΕπ"

    sort_order = Column(Integer, default=0)
    is_active = Column(Boolean, default=True)
    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow)

    doc_set = relationship("CMDocSet", back_populates="items")


class CMCaseDocChecklist(Base):
    __tablename__ = "cm_case_doc_checklists"
    id = Column(Integer, primary_key=True, index=True)
    case_id = Column(Integer, ForeignKey("cm_cases.id"), nullable=False, index=True)
    doc_set_id = Column(Integer, ForeignKey("cm_doc_sets.id"), nullable=True)
    title = Column(String(300))
    notes = Column(Text)
    status = Column(String(20), default="active")   # active | hidden
    assigned_by_id = Column(Integer, ForeignKey("cm_users.id"), nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow)
    items = relationship(
        "CMCaseDocChecklistItem",
        back_populates="checklist",
        cascade="all, delete-orphan",
        order_by="CMCaseDocChecklistItem.sort_order",
    )


class CMCaseDocChecklistItem(Base):
    __tablename__ = "cm_case_doc_checklist_items"
    id = Column(Integer, primary_key=True, index=True)
    checklist_id = Column(
        Integer, ForeignKey("cm_case_doc_checklists.id"), nullable=False, index=True
    )
    # snapshot from doc-set item
    item_code = Column(String(20))
    opske_code = Column(String(20))
    group_code = Column(String(5))
    group_name = Column(String(100))
    title = Column(String(300), nullable=False)
    description = Column(Text)
    requirement_type = Column(String(30))
    condition_notes = Column(Text)
    # per-checklist state
    is_applicable = Column(Boolean, default=True)   # on/off toggle
    is_received = Column(Boolean, default=False)    # document submitted
    received_at = Column(DateTime, nullable=True)
    client_notes = Column(Text)
    sort_order = Column(Integer, default=0)
    checklist = relationship("CMCaseDocChecklist", back_populates="items")


class CMAppSetting(Base):
    __tablename__ = "cm_app_settings"
    id = Column(Integer, primary_key=True, index=True)
    key = Column(String(100), unique=True, nullable=False, index=True)
    value = Column(Text, nullable=False)  # JSON string
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)


class CMLeadAssignmentRule(Base):
    __tablename__ = "cm_lead_assignment_rules"

    id = Column(Integer, primary_key=True, index=True)
    program_category = Column(String(100), nullable=True)   # None = catch-all for any program
    consultant_id = Column(Integer, ForeignKey("cm_users.id"), nullable=False)
    weight = Column(Integer, default=1, nullable=False)      # relative weight for round-robin
    is_active = Column(Boolean, default=True, nullable=False)
    assignment_count = Column(Integer, default=0, nullable=False)  # tracks round-robin position
    sort_order = Column(Integer, default=0)
    created_at = Column(DateTime, default=datetime.utcnow)

    consultant = relationship("CMUser", foreign_keys=[consultant_id])



class CMInboxMessage(Base):
    """Every Viber (Chatwoot) / email (Gmail) message we exchange with a client, stored in CM
    so consultants can be notified, mark things read and reply without opening Chatwoot/Gmail."""
    __tablename__ = "cm_inbox_messages"

    id = Column(Integer, primary_key=True, index=True)
    lead_id = Column(Integer, ForeignKey("cm_leads.id", ondelete="SET NULL"), nullable=True, index=True)
    channel = Column(String(10), nullable=False)          # viber | email
    direction = Column(String(3), nullable=False)         # in | out
    external_id = Column(String(250), nullable=False)     # cw-<conv>-<msg> | gm-<mailbox>-<id> | cm-<uuid>
    conv_ref = Column(String(120))                        # Chatwoot conversation id | Gmail thread id
    contact = Column(String(200), index=True)             # phone digits | email address
    contact_name = Column(String(200))
    subject = Column(String(500))
    text = Column(Text)
    attachments = Column(JSON, nullable=True)
    mailbox = Column(String(200))
    rfc_message_id = Column(String(400))
    ts = Column(DateTime, nullable=False, index=True)
    is_read = Column(Boolean, default=False, index=True)
    read_at = Column(DateTime, nullable=True)
    read_by = Column(Integer, nullable=True)
    sent_by = Column(String(120))
    is_backlog = Column(Boolean, default=False)           # imported unread backlog (no pop-up notifications)
    created_at = Column(DateTime, default=datetime.utcnow)

    __table_args__ = (UniqueConstraint("channel", "external_id", name="uq_inbox_channel_external"),)


class CMInboxHydration(Base):
    """Marks that a lead's recent history was copied from Chatwoot/Gmail into cm_inbox_messages."""
    __tablename__ = "cm_inbox_hydration"
    lead_id = Column(Integer, primary_key=True)
    at = Column(DateTime, default=datetime.utcnow)


class CMAutoMessageRule(Base):
    """An automatic message (email and/or Viber) sent a set time after a lead is created."""
    __tablename__ = "cm_auto_message_rules"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(200), nullable=False)
    enabled = Column(Boolean, default=False)
    programs = Column(JSON, nullable=True)            # program categories; empty/None = all programs
    statuses = Column(JSON, nullable=True)            # lead statuses on which the rule may fire (checked at send time)
    delay_minutes = Column(Integer, default=1440)     # after lead creation
    channel = Column(String(10), default="email")     # email | viber | both
    email_subject = Column(String(300))
    email_html = Column(Text)
    use_template = Column(Boolean, default=True)      # wrap the HTML in the i-Mentor branded template
    viber_text = Column(Text)
    stop_on_reply = Column(Boolean, default=True)     # skip clients who already wrote to us
    respect_window = Column(Boolean, default=True)    # only inside the follow-up send window (10-19, no Sundays)
    max_overdue_days = Column(Integer, default=3)     # never send later than delay + this many days
    daily_cap = Column(Integer, default=100)
    active_from = Column(DateTime, default=datetime.utcnow)   # only leads created after this moment
    created_before = Column(DateTime, nullable=True)          # optional upper bound (to split old leads from new ones)
    created_by = Column(String(120))
    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)


class CMAutoMessageLog(Base):
    """One row per (rule, lead): guarantees a rule fires at most once for a lead."""
    __tablename__ = "cm_auto_message_log"

    id = Column(Integer, primary_key=True, index=True)
    rule_id = Column(Integer, ForeignKey("cm_auto_message_rules.id", ondelete="CASCADE"), nullable=False, index=True)
    lead_id = Column(Integer, ForeignKey("cm_leads.id", ondelete="CASCADE"), nullable=False, index=True)
    attempts = Column(Integer, default=0)
    done = Column(Boolean, default=False)
    sent_email = Column(Boolean, default=False)
    sent_viber = Column(Boolean, default=False)
    status = Column(String(20))                       # sent | partial | failed
    error = Column(Text, nullable=True)
    sent_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)

    __table_args__ = (UniqueConstraint("rule_id", "lead_id", name="uq_automsg_rule_lead"),)


class CMCallEvent(Base):
    """A phone call seen by the softphone script (ringing) or imported from the calls sheet."""
    __tablename__ = "cm_call_events"

    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("cm_users.id"), nullable=True, index=True)
    number = Column(String(60), nullable=False)
    number10 = Column(String(12), index=True)
    direction = Column(String(10), default="in")             # in | out
    source = Column(String(20), default="softphone")         # softphone | sheet
    lead_id = Column(Integer, ForeignKey("cm_leads.id"), nullable=True, index=True)
    case_id = Column(Integer, ForeignKey("cm_cases.id"), nullable=True, index=True)
    matched = Column(String(10), nullable=True)              # case | lead | none
    answered = Column(Boolean, nullable=True)
    duration_sec = Column(Integer, nullable=True)
    outcome = Column(String(30), nullable=True)
    external_id = Column(String(120), unique=True, nullable=True)
    note = Column(Text, nullable=True)
    noted_by = Column(String(100), nullable=True)
    noted_at = Column(DateTime, nullable=True)
    next_action_date = Column(Date, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow, index=True)


class CMLeadActivity(Base):
    """Who changed a lead's status / reminder date (comments and sent messages are read from their own tables)."""
    __tablename__ = "cm_lead_activity"

    id = Column(Integer, primary_key=True, index=True)
    lead_id = Column(Integer, nullable=False, index=True)
    user_id = Column(Integer, nullable=True, index=True)
    kind = Column(String(20), nullable=False)      # status | reminder
    detail = Column(String(200))
    created_at = Column(DateTime, default=datetime.utcnow, index=True)
