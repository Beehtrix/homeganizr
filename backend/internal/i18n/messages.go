package i18n

// MessageID identifies a message in the catalogues. Every id is declared
// here, and only here, as a constant; the catalogue tests compare these
// constants with the catalogues and check that each one is used.
type MessageID string

// The schedule sentence and the editor's note under it (package schedule).
//
// The messages that depend on the interval ("every N") are plural messages
// keyed on it, so that the sentence for an interval of 1 can be worded
// differently as a whole.
const (
	ScheduleOnceOn        MessageID = "schedule.once.on"
	ScheduleOnceBy        MessageID = "schedule.once.by"
	ScheduleOnceWhenever  MessageID = "schedule.once.whenever"
	ScheduleShorterMonths MessageID = "schedule.shorter_months"
	ScheduleUntil         MessageID = "schedule.until"

	// A schedule with a time of day: the one-off sentences carry it whole,
	// and a repeating schedule gets ScheduleAt after its rule.
	ScheduleOnceOnAt MessageID = "schedule.once.on_at"
	ScheduleOnceByAt MessageID = "schedule.once.by_at"
	ScheduleAt       MessageID = "schedule.at"

	ScheduleAfterCompletionDay   MessageID = "schedule.after_completion.day"
	ScheduleAfterCompletionWeek  MessageID = "schedule.after_completion.week"
	ScheduleAfterCompletionMonth MessageID = "schedule.after_completion.month"
	ScheduleAfterCompletionYear  MessageID = "schedule.after_completion.year"

	ScheduleIntervalDay   MessageID = "schedule.calendar.interval.day"
	ScheduleIntervalWeek  MessageID = "schedule.calendar.interval.week"
	ScheduleIntervalMonth MessageID = "schedule.calendar.interval.month"
	ScheduleIntervalYear  MessageID = "schedule.calendar.interval.year"

	ScheduleWeekdays   MessageID = "schedule.calendar.weekdays"
	ScheduleDayOfMonth MessageID = "schedule.calendar.day_of_month"
	ScheduleNthFirst   MessageID = "schedule.calendar.nth_weekday.first"
	ScheduleNthSecond  MessageID = "schedule.calendar.nth_weekday.second"
	ScheduleNthThird   MessageID = "schedule.calendar.nth_weekday.third"
	ScheduleNthFourth  MessageID = "schedule.calendar.nth_weekday.fourth"
	ScheduleNthLast    MessageID = "schedule.calendar.nth_weekday.last"

	ScheduleNoteWhenever        MessageID = "schedule.note.whenever"
	ScheduleNoteAfterCompletion MessageID = "schedule.note.after_completion"
	ScheduleNoteCountedFrom     MessageID = "schedule.note.counted_from"
	ScheduleNoteFixed           MessageID = "schedule.note.fixed"
)

// Why a schedule is invalid (schedule.ValidationError), one whole sentence
// per problem.
const (
	ScheduleInvalidKindMixed            MessageID = "schedule.invalid.kind_mixed"
	ScheduleInvalidKindUnknown          MessageID = "schedule.invalid.kind_unknown"
	ScheduleInvalidOneOffModeUnknown    MessageID = "schedule.invalid.one_off_mode_unknown"
	ScheduleInvalidOneOffDateRequired   MessageID = "schedule.invalid.one_off_date_required"
	ScheduleInvalidOneOffDateInvalid    MessageID = "schedule.invalid.one_off_date_invalid"
	ScheduleInvalidOneOffDateUnexpected MessageID = "schedule.invalid.one_off_date_unexpected"
	ScheduleInvalidOneOffDatePast       MessageID = "schedule.invalid.one_off_date_past"
	ScheduleInvalidUnitUnknown          MessageID = "schedule.invalid.unit_unknown"
	ScheduleInvalidEveryRange           MessageID = "schedule.invalid.every_range"
	ScheduleInvalidFirstDueRequired     MessageID = "schedule.invalid.first_due_required"
	ScheduleInvalidFirstDueInvalid      MessageID = "schedule.invalid.first_due_invalid"
	ScheduleInvalidFirstDuePast         MessageID = "schedule.invalid.first_due_past"
	ScheduleInvalidLastDoneNewTaskOnly  MessageID = "schedule.invalid.last_done_new_task_only"
	ScheduleInvalidLastDoneWithFirstDue MessageID = "schedule.invalid.last_done_with_first_due"
	ScheduleInvalidLastDoneInvalid      MessageID = "schedule.invalid.last_done_invalid"
	ScheduleInvalidLastDoneNotEarlier   MessageID = "schedule.invalid.last_done_not_earlier"
	ScheduleInvalidLastDoneDueInvalid   MessageID = "schedule.invalid.last_done_due_invalid"
	ScheduleInvalidLastDoneDuePast      MessageID = "schedule.invalid.last_done_due_past"
	ScheduleInvalidEndInvalid           MessageID = "schedule.invalid.end_invalid"
	ScheduleInvalidEndBeforeStart       MessageID = "schedule.invalid.end_before_start"
	ScheduleInvalidEndPast              MessageID = "schedule.invalid.end_past"
	ScheduleInvalidNoDateBeforeEnd      MessageID = "schedule.invalid.no_date_before_end"
	ScheduleInvalidPatternUnknown       MessageID = "schedule.invalid.pattern_unknown"
	ScheduleInvalidFromRequired         MessageID = "schedule.invalid.from_required"
	ScheduleInvalidFromInvalid          MessageID = "schedule.invalid.from_invalid"
	ScheduleInvalidFieldUnexpected      MessageID = "schedule.invalid.field_unexpected"
	ScheduleInvalidWeekdaysEmpty        MessageID = "schedule.invalid.weekdays_empty"
	ScheduleInvalidWeekdayRepeated      MessageID = "schedule.invalid.weekday_repeated"
	ScheduleInvalidWeekdayUnknown       MessageID = "schedule.invalid.weekday_unknown"
	ScheduleInvalidWeekdayRequired      MessageID = "schedule.invalid.weekday_required"
	ScheduleInvalidDayOfMonthRange      MessageID = "schedule.invalid.day_of_month_range"
	ScheduleInvalidOrdinalUnknown       MessageID = "schedule.invalid.ordinal_unknown"
	ScheduleInvalidPolicyUnknown        MessageID = "schedule.invalid.policy_unknown"
	ScheduleInvalidPausedNotRepeating   MessageID = "schedule.invalid.paused_not_repeating"
	ScheduleInvalidPausedNew            MessageID = "schedule.invalid.paused_new"
)

// Dates and lists.
const (
	DateLong MessageID = "date.long"

	DateWeekdayMonday    MessageID = "date.weekday.monday"
	DateWeekdayTuesday   MessageID = "date.weekday.tuesday"
	DateWeekdayWednesday MessageID = "date.weekday.wednesday"
	DateWeekdayThursday  MessageID = "date.weekday.thursday"
	DateWeekdayFriday    MessageID = "date.weekday.friday"
	DateWeekdaySaturday  MessageID = "date.weekday.saturday"
	DateWeekdaySunday    MessageID = "date.weekday.sunday"

	DateWeekdayRecurringMonday    MessageID = "date.weekday_recurring.monday"
	DateWeekdayRecurringTuesday   MessageID = "date.weekday_recurring.tuesday"
	DateWeekdayRecurringWednesday MessageID = "date.weekday_recurring.wednesday"
	DateWeekdayRecurringThursday  MessageID = "date.weekday_recurring.thursday"
	DateWeekdayRecurringFriday    MessageID = "date.weekday_recurring.friday"
	DateWeekdayRecurringSaturday  MessageID = "date.weekday_recurring.saturday"
	DateWeekdayRecurringSunday    MessageID = "date.weekday_recurring.sunday"

	DateWeekdayPluralMonday    MessageID = "date.weekday_plural.monday"
	DateWeekdayPluralTuesday   MessageID = "date.weekday_plural.tuesday"
	DateWeekdayPluralWednesday MessageID = "date.weekday_plural.wednesday"
	DateWeekdayPluralThursday  MessageID = "date.weekday_plural.thursday"
	DateWeekdayPluralFriday    MessageID = "date.weekday_plural.friday"
	DateWeekdayPluralSaturday  MessageID = "date.weekday_plural.saturday"
	DateWeekdayPluralSunday    MessageID = "date.weekday_plural.sunday"

	DateMonthJanuary   MessageID = "date.month.january"
	DateMonthFebruary  MessageID = "date.month.february"
	DateMonthMarch     MessageID = "date.month.march"
	DateMonthApril     MessageID = "date.month.april"
	DateMonthMay       MessageID = "date.month.may"
	DateMonthJune      MessageID = "date.month.june"
	DateMonthJuly      MessageID = "date.month.july"
	DateMonthAugust    MessageID = "date.month.august"
	DateMonthSeptember MessageID = "date.month.september"
	DateMonthOctober   MessageID = "date.month.october"
	DateMonthNovember  MessageID = "date.month.november"
	DateMonthDecember  MessageID = "date.month.december"

	DateDayOrdinal1  MessageID = "date.day_ordinal.1"
	DateDayOrdinal2  MessageID = "date.day_ordinal.2"
	DateDayOrdinal3  MessageID = "date.day_ordinal.3"
	DateDayOrdinal4  MessageID = "date.day_ordinal.4"
	DateDayOrdinal5  MessageID = "date.day_ordinal.5"
	DateDayOrdinal6  MessageID = "date.day_ordinal.6"
	DateDayOrdinal7  MessageID = "date.day_ordinal.7"
	DateDayOrdinal8  MessageID = "date.day_ordinal.8"
	DateDayOrdinal9  MessageID = "date.day_ordinal.9"
	DateDayOrdinal10 MessageID = "date.day_ordinal.10"
	DateDayOrdinal11 MessageID = "date.day_ordinal.11"
	DateDayOrdinal12 MessageID = "date.day_ordinal.12"
	DateDayOrdinal13 MessageID = "date.day_ordinal.13"
	DateDayOrdinal14 MessageID = "date.day_ordinal.14"
	DateDayOrdinal15 MessageID = "date.day_ordinal.15"
	DateDayOrdinal16 MessageID = "date.day_ordinal.16"
	DateDayOrdinal17 MessageID = "date.day_ordinal.17"
	DateDayOrdinal18 MessageID = "date.day_ordinal.18"
	DateDayOrdinal19 MessageID = "date.day_ordinal.19"
	DateDayOrdinal20 MessageID = "date.day_ordinal.20"
	DateDayOrdinal21 MessageID = "date.day_ordinal.21"
	DateDayOrdinal22 MessageID = "date.day_ordinal.22"
	DateDayOrdinal23 MessageID = "date.day_ordinal.23"
	DateDayOrdinal24 MessageID = "date.day_ordinal.24"
	DateDayOrdinal25 MessageID = "date.day_ordinal.25"
	DateDayOrdinal26 MessageID = "date.day_ordinal.26"
	DateDayOrdinal27 MessageID = "date.day_ordinal.27"
	DateDayOrdinal28 MessageID = "date.day_ordinal.28"
	DateDayOrdinal29 MessageID = "date.day_ordinal.29"
	DateDayOrdinal30 MessageID = "date.day_ordinal.30"
	DateDayOrdinal31 MessageID = "date.day_ordinal.31"

	// A time of day, on a 24-hour clock, or on a 12-hour clock before and
	// after noon.
	TimeH24   MessageID = "time.h24"
	TimeH12AM MessageID = "time.h12.am"
	TimeH12PM MessageID = "time.h12.pm"

	ListPair   MessageID = "list.pair"
	ListMiddle MessageID = "list.middle"
	ListEnd    MessageID = "list.end"
)

// Error answers, by stable error code and variant, sent over HTTP and inside
// MCP results.
const (
	ErrorInternalUnexpected         MessageID = "error.internal.unexpected"
	ErrorNotFoundPath               MessageID = "error.not_found.path"
	ErrorMethodNotAllowedPath       MessageID = "error.method_not_allowed.path"
	ErrorUnsupportedMediaTypeNoJSON MessageID = "error.unsupported_media_type.not_json"
	ErrorNotSignedIn                MessageID = "error.not_signed_in.required"
	ErrorPayloadTooLargeBody        MessageID = "error.payload_too_large.body"
	ErrorUnavailableDependency      MessageID = "error.unavailable.dependency"
	ErrorTimeoutDeadline            MessageID = "error.timeout.deadline"
	ErrorToolDisabled               MessageID = "error.tool_disabled.disabled"
	ErrorNotFoundSession            MessageID = "error.not_found.session"
	ErrorForbiddenRefused           MessageID = "error.forbidden.refused"

	// Signing in and creating a household.
	ErrorInvalidCredentials        MessageID = "error.invalid_credentials.wrong"
	ErrorTooManyAttempts           MessageID = "error.too_many_attempts.sign_in"
	ErrorWrongPassword             MessageID = "error.wrong_password.again"
	ErrorPasswordTooShort          MessageID = "error.password_too_short.creation"
	ErrorInvalidTimeZone           MessageID = "error.invalid_time_zone.unknown"
	ErrorHouseholdCreationClosed   MessageID = "error.household_creation_closed.closed"
	ErrorTooManyRequests           MessageID = "error.too_many_requests.wait"
	ErrorInvalidNameBlank          MessageID = "error.invalid_name.blank"
	ErrorInvalidNameCharacters     MessageID = "error.invalid_name.characters"
	ErrorInvalidNameTooLong        MessageID = "error.invalid_name.too_long"
	ErrorInvalidEmailShape         MessageID = "error.invalid_email.shape"
	ErrorInvalidRoomNameBlank      MessageID = "error.invalid_name.room_blank"
	ErrorInvalidRoomNameCharacters MessageID = "error.invalid_name.room_characters"
	ErrorInvalidRoomNameTooLong    MessageID = "error.invalid_name.room_too_long"
	ErrorRoomsBusy                 MessageID = "error.unavailable.rooms_busy"
	ErrorRoomNameTaken             MessageID = "error.room_name_taken.taken"
	ErrorTooManyRooms              MessageID = "error.too_many_rooms.limit"
	ErrorRoomsChanged              MessageID = "error.rooms_changed.stale"
	ErrorRoomNotFound              MessageID = "error.room_not_found.missing"
	ErrorCrossOrigin               MessageID = "error.cross_origin.refused"

	// Tasks and Now.
	ErrorInvalidTitleBlank      MessageID = "error.invalid_title.blank"
	ErrorInvalidTitleTooLong    MessageID = "error.invalid_title.too_long"
	ErrorInvalidTitleCharacters MessageID = "error.invalid_title.characters"
	ErrorInvalidNotesTooLong    MessageID = "error.invalid_notes.too_long"
	ErrorInvalidNotesCharacters MessageID = "error.invalid_notes.characters"
	ErrorInvalidTimeOfDay       MessageID = "error.invalid_time_of_day.malformed"
	ErrorTimeOfDayUndated       MessageID = "error.invalid_time_of_day.undated"
	ErrorTaskMemberNotFound     MessageID = "error.member_not_found.task_assignee"
	ErrorTaskRoomNotFound       MessageID = "error.room_not_found.task_room"
	ErrorTooManyTasks           MessageID = "error.too_many_tasks.limit"
	ErrorTasksBusy              MessageID = "error.unavailable.tasks_busy"
	ErrorNowBusy                MessageID = "error.unavailable.now_busy"
	ErrorTaskNotFound           MessageID = "error.task_not_found.missing"
	ErrorOccurrenceNotFound     MessageID = "error.occurrence_not_found.missing"
	ErrorOccurrenceNotOpen      MessageID = "error.occurrence_not_open.stale"
	ErrorCannotUndo             MessageID = "error.cannot_undo.too_late"
	ErrorTaskNotRepeating       MessageID = "error.task_not_repeating.one_off"
	ErrorTaskEnded              MessageID = "error.task_ended.no_dates"
	ErrorTooManyPausedTasks     MessageID = "error.too_many_paused_tasks.limit"

	ErrorInvalidRequestBodyUndecodable        MessageID = "error.invalid_request.body_undecodable"
	ErrorInvalidRequestBodyFieldWrongType     MessageID = "error.invalid_request.body_field_wrong_type"
	ErrorInvalidRequestBodyFieldSpelling      MessageID = "error.invalid_request.body_field_spelling"
	ErrorInvalidRequestBodyNotJSON            MessageID = "error.invalid_request.body_not_json"
	ErrorInvalidRequestBodyNotUTF8            MessageID = "error.invalid_request.body_not_utf8"
	ErrorInvalidRequestBodyTrailingData       MessageID = "error.invalid_request.body_trailing_data"
	ErrorInvalidRequestBodyDuplicateKey       MessageID = "error.invalid_request.body_duplicate_key"
	ErrorInvalidRequestBodyNumberOutOfRange   MessageID = "error.invalid_request.body_number_out_of_range"
	ErrorInvalidRequestBodyTooDeep            MessageID = "error.invalid_request.body_too_deep"
	ErrorInvalidRequestParameterUnreadable    MessageID = "error.invalid_request.parameter_unreadable"
	ErrorInvalidRequestNamedParameterRequired MessageID = "error.invalid_request.named_parameter_required"
	ErrorInvalidRequestNamedParameterUnread   MessageID = "error.invalid_request.named_parameter_unreadable"
	ErrorInvalidRequestWrongOperation         MessageID = "error.invalid_request.wrong_operation"
	ErrorInvalidRequestBatch                  MessageID = "error.invalid_request.batch"
	ErrorInvalidRequestNotMCP                 MessageID = "error.invalid_request.not_mcp"
	ErrorInvalidRequestMCPAccept              MessageID = "error.invalid_request.mcp_accept"

	// A request that breaks the contract: what broke (the request, a
	// parameter in one of the four places a parameter can be, the body, or a
	// field of one of them) and how.
	ErrorContractRequestUnsatisfied      MessageID = "error.invalid_request.contract.request.unsatisfied"
	ErrorContractRequestMismatch         MessageID = "error.invalid_request.contract.request.mismatch"
	ErrorContractRequestRequired         MessageID = "error.invalid_request.contract.request.required"
	ErrorContractRequestEmpty            MessageID = "error.invalid_request.contract.request.empty"
	ErrorContractRequestUnparsable       MessageID = "error.invalid_request.contract.request.unparsable"
	ErrorContractBodyUnsatisfied         MessageID = "error.invalid_request.contract.body.unsatisfied"
	ErrorContractBodyMismatch            MessageID = "error.invalid_request.contract.body.mismatch"
	ErrorContractBodyRequired            MessageID = "error.invalid_request.contract.body.required"
	ErrorContractBodyEmpty               MessageID = "error.invalid_request.contract.body.empty"
	ErrorContractBodyUnparsable          MessageID = "error.invalid_request.contract.body.unparsable"
	ErrorContractRequestFieldUnsatisfied MessageID = "error.invalid_request.contract.request_field.unsatisfied"
	ErrorContractRequestFieldMismatch    MessageID = "error.invalid_request.contract.request_field.mismatch"
	ErrorContractBodyFieldUnsatisfied    MessageID = "error.invalid_request.contract.body_field.unsatisfied"
	ErrorContractBodyFieldMismatch       MessageID = "error.invalid_request.contract.body_field.mismatch"

	ErrorContractPathParameterUnsatisfied      MessageID = "error.invalid_request.contract.path_parameter.unsatisfied"
	ErrorContractPathParameterMismatch         MessageID = "error.invalid_request.contract.path_parameter.mismatch"
	ErrorContractPathParameterRequired         MessageID = "error.invalid_request.contract.path_parameter.required"
	ErrorContractPathParameterEmpty            MessageID = "error.invalid_request.contract.path_parameter.empty"
	ErrorContractPathParameterUnparsable       MessageID = "error.invalid_request.contract.path_parameter.unparsable"
	ErrorContractPathParameterFieldUnsatisfied MessageID = "error.invalid_request.contract.path_parameter_field.unsatisfied"
	ErrorContractPathParameterFieldMismatch    MessageID = "error.invalid_request.contract.path_parameter_field.mismatch"

	ErrorContractQueryParameterUnsatisfied      MessageID = "error.invalid_request.contract.query_parameter.unsatisfied"
	ErrorContractQueryParameterMismatch         MessageID = "error.invalid_request.contract.query_parameter.mismatch"
	ErrorContractQueryParameterRequired         MessageID = "error.invalid_request.contract.query_parameter.required"
	ErrorContractQueryParameterEmpty            MessageID = "error.invalid_request.contract.query_parameter.empty"
	ErrorContractQueryParameterUnparsable       MessageID = "error.invalid_request.contract.query_parameter.unparsable"
	ErrorContractQueryParameterFieldUnsatisfied MessageID = "error.invalid_request.contract.query_parameter_field.unsatisfied"
	ErrorContractQueryParameterFieldMismatch    MessageID = "error.invalid_request.contract.query_parameter_field.mismatch"

	ErrorContractHeaderParameterUnsatisfied      MessageID = "error.invalid_request.contract.header_parameter.unsatisfied"
	ErrorContractHeaderParameterMismatch         MessageID = "error.invalid_request.contract.header_parameter.mismatch"
	ErrorContractHeaderParameterRequired         MessageID = "error.invalid_request.contract.header_parameter.required"
	ErrorContractHeaderParameterEmpty            MessageID = "error.invalid_request.contract.header_parameter.empty"
	ErrorContractHeaderParameterUnparsable       MessageID = "error.invalid_request.contract.header_parameter.unparsable"
	ErrorContractHeaderParameterFieldUnsatisfied MessageID = "error.invalid_request.contract.header_parameter_field.unsatisfied"
	ErrorContractHeaderParameterFieldMismatch    MessageID = "error.invalid_request.contract.header_parameter_field.mismatch"

	ErrorContractCookieParameterUnsatisfied      MessageID = "error.invalid_request.contract.cookie_parameter.unsatisfied"
	ErrorContractCookieParameterMismatch         MessageID = "error.invalid_request.contract.cookie_parameter.mismatch"
	ErrorContractCookieParameterRequired         MessageID = "error.invalid_request.contract.cookie_parameter.required"
	ErrorContractCookieParameterEmpty            MessageID = "error.invalid_request.contract.cookie_parameter.empty"
	ErrorContractCookieParameterUnparsable       MessageID = "error.invalid_request.contract.cookie_parameter.unparsable"
	ErrorContractCookieParameterFieldUnsatisfied MessageID = "error.invalid_request.contract.cookie_parameter_field.unsatisfied"
	ErrorContractCookieParameterFieldMismatch    MessageID = "error.invalid_request.contract.cookie_parameter_field.mismatch"

	ErrorInvalidArgumentsRefused         MessageID = "error.invalid_arguments.refused"
	ErrorInvalidArgumentsNotObject       MessageID = "error.invalid_arguments.not_object"
	ErrorInvalidArgumentsUnknownName     MessageID = "error.invalid_arguments.unknown_name"
	ErrorInvalidArgumentsNotScalar       MessageID = "error.invalid_arguments.not_scalar"
	ErrorInvalidArgumentsRequired        MessageID = "error.invalid_arguments.required"
	ErrorInvalidArgumentsEmpty           MessageID = "error.invalid_arguments.empty"
	ErrorInvalidArgumentsListItems       MessageID = "error.invalid_arguments.list_items"
	ErrorInvalidArgumentsNotScalarOrList MessageID = "error.invalid_arguments.not_scalar_or_list"

	MCPResultNoContent MessageID = "mcp.result.no_content"
	MCPResultFailed    MessageID = "mcp.result.failed"
)

const (
	ErrorConfirmationLink     MessageID = "error.confirmation.link_unusable"
	ErrorConfirmationPassword MessageID = "error.confirmation.password_mismatch"
	ErrorConfirmationDelivery MessageID = "error.confirmation.delivery_unavailable"
	ErrorConfirmationSignedIn MessageID = "error.confirmation.already_signed_in"

	MailConfirmationSubject    MessageID = "mail.confirmation.subject"
	MailConfirmationBody       MessageID = "mail.confirmation.body"
	MailConfirmationLink       MessageID = "mail.confirmation.link"
	MailLinkLine               MessageID = "mail.link_line"
	MailExistingAccountSubject MessageID = "mail.existing_account.subject"
	MailExistingAccountBody    MessageID = "mail.existing_account.body"
	MailExistingAccountLink    MessageID = "mail.existing_account.link"
)

// Devices.
const (
	ErrorDeviceNotFound MessageID = "error.device_not_found.missing"
	ErrorCurrentDevice  MessageID = "error.current_device.this"
)

// Members and invites.
const (
	ErrorNotHouseholdOwner    MessageID = "error.not_household_owner.refused"
	ErrorMemberNotFound       MessageID = "error.member_not_found.missing"
	ErrorOwnerCannotBeRemoved MessageID = "error.owner_cannot_be_removed.self"
	ErrorMembersBusy          MessageID = "error.unavailable.members_busy"
	ErrorInviteNotFound       MessageID = "error.invite_not_found.missing"
	ErrorAlreadyInvited       MessageID = "error.already_invited.waiting"
	ErrorHouseholdFull        MessageID = "error.household_full.limit"
	ErrorInviteDailyLimit     MessageID = "error.invite_daily_limit.today"
	ErrorInviteMailPaused     MessageID = "error.invite_mail_paused.hour"
	ErrorInviteDelivery       MessageID = "error.invite.delivery_unavailable"
	ErrorInviteLink           MessageID = "error.invite.link_unusable"
	ErrorInviteSignedIn       MessageID = "error.invite.already_signed_in"

	MailInviteSubject             MessageID = "mail.invite.subject"
	MailInviteBody                MessageID = "mail.invite.body"
	MailInviteLink                MessageID = "mail.invite.link"
	MailInviteExistingAccountBody MessageID = "mail.invite_existing_account.body"
)

// Forgotten password.
const (
	ErrorPasswordResetLink     MessageID = "error.password_reset.link_unusable"
	ErrorPasswordResetSignedIn MessageID = "error.password_reset.already_signed_in"
	ErrorPasswordResetDelivery MessageID = "error.password_reset.delivery_unavailable"
	ErrorPasswordResetTooMany  MessageID = "error.too_many_requests.password_reset"

	MailPasswordResetSubject     MessageID = "mail.password_reset.subject"
	MailPasswordResetBodyHours   MessageID = "mail.password_reset.body_hours"
	MailPasswordResetBodyMinutes MessageID = "mail.password_reset.body_minutes"
	MailPasswordResetLink        MessageID = "mail.password_reset.link"
)

// Agent access: access tokens, the household's limits, and the agent
// endpoint's refusals.
const (
	ErrorInvalidToken               MessageID = "error.invalid_token.refused"
	ErrorAgentAccessOff             MessageID = "error.agent_access_off.off"
	ErrorToolNotOnToken             MessageID = "error.tool_not_on_token.missing"
	ErrorInvalidTokenNameBlank      MessageID = "error.invalid_name.token_blank"
	ErrorInvalidTokenNameCharacters MessageID = "error.invalid_name.token_characters"
	ErrorInvalidTokenNameTooLong    MessageID = "error.invalid_name.token_too_long"
	ErrorTooManyTokens              MessageID = "error.too_many_tokens.limit"
	ErrorAgentTokenNotFound         MessageID = "error.agent_token_not_found.missing"
	ErrorUnknownTool                MessageID = "error.unknown_tool.unknown"
	ErrorToolNeedsReadWrite         MessageID = "error.tool_needs_read_write.read_only"
	ErrorToolSwitchedOff            MessageID = "error.tool_switched_off.off"
	ErrorTooManyNewTokens           MessageID = "error.too_many_new_tokens.limit"
	ErrorConflictingSwitches        MessageID = "error.conflicting_switches.both"
	ErrorToolCheckUnavailable       MessageID = "error.unavailable.tool_check"
)
