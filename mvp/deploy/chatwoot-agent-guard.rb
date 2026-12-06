# Chatwoot v4.20.3 initializer, mounted at
# /app/config/initializers/esse_support_agent_guard.rb.
# Serialize the final bot message INSERT with conversation status changes.
# Native AgentBot HTTP APIs lack an atomic pending-status precondition.
module EsseSupportAgentGuard
  extend ActiveSupport::Concern

  included do
    # Appended after upstream before_action :conversation and authentication.
    around_action :esse_support_guard_message_creation, only: :create
  end

  private

  def esse_support_guard_message_creation
    sender = Current.user || @resource
    bot_request = sender.is_a?(AgentBot) || params[:sender_type] == 'AgentBot'
    human_reply = sender.is_a?(User) && !bot_request &&
                  (params[:message_type].presence || 'outgoing') == 'outgoing'

    unless bot_request || human_reply
      yield
      return
    end

    @conversation.with_lock do
      if bot_request && !@conversation.pending?
        render json: { error: 'Conversation is no longer pending' }, status: :conflict
      else
        # A regular AgentBot inbox does not automatically open on human reply
        # in upstream Message#mark_pending_conversation_as_open_for_human_response.
        # Change status before message INSERT in the same DB transaction.
        @conversation.open! if human_reply && @conversation.pending?
        yield
      end
    end
  end
end

Rails.application.config.to_prepare do
  controller = Api::V1::Accounts::Conversations::MessagesController
  controller.include(EsseSupportAgentGuard) unless controller < EsseSupportAgentGuard
end