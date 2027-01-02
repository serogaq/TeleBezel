#include "fakes/fake_transport.hpp"
#include "telebezel/registry.hpp"
#include "telebezel/runtime/account_store.hpp"
#include "telebezel/runtime/support.hpp"
#include "telebezel/td_runtime.hpp"
#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <filesystem>
#include <fstream>
#include <future>
#include <gtest/gtest.h>
#include <latch>
#include <mutex>
#include <optional>
#include <queue>
#include <set>
#include <stdexcept>
#include <td/telegram/td_api.h>
#include <thread>

namespace {
namespace td_api = td::td_api;

using telebezel::testing::FakeTransport;

template <class Predicate> void wait_until(Predicate predicate, int attempts = 100) {
  for (int attempt = 0; attempt < attempts; ++attempt) {
    if (predicate())
      return;
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
  }
  throw std::runtime_error("runtime test wait timed out");
}
std::string item_field(const nlohmann::json &result, const char *key) {
  const auto item = result.find("item");
  return item != result.end() && item->is_object() ? item->value(key, std::string{}) : std::string{};
}
std::string nullable(const nlohmann::json &value, const char *key) {
  const auto found = value.find(key);
  return found != value.end() && found->is_string() ? found->get<std::string>() : std::string{};
}
} // namespace

TEST(CacheBudgetTest, EnforcesPerChatAccountAndProcessLimits) {
  telebezel::Config config;
  config.cache_messages_per_chat = 2;
  config.cache_messages_per_account = 3;
  config.cache_messages_per_process = 4;
  config.cache_projection_bytes = 4096;
  telebezel::runtime::AccountStore store(config);
  auto &first = store.accounts_["first"];
  auto &second = store.accounts_["second"];
  first.interest_counts[7] = 1;
  store.put_message(first, {7, 1}, {{"date", 1}, {"id", "1"}});
  store.put_message(first, {7, 2}, {{"date", 2}, {"id", "2"}});
  store.put_message(first, {7, 3}, {{"date", 3}, {"id", "3"}});
  ASSERT_FALSE(first.messages.contains({7, 1}));
  store.put_message(first, {8, 4}, {{"date", 4}, {"id", "4"}});
  store.put_message(second, {9, 5}, {{"date", 5}, {"id", "5"}});
  store.put_message(second, {9, 6}, {{"date", 6}, {"id", "6"}});
  ASSERT_EQ(first.messages.size() + second.messages.size(), 4);
  ASSERT_TRUE(first.messages.contains({7, 2}));
  ASSERT_FALSE(first.messages.contains({8, 4}));
}

TEST(MessageContentTest, NamesTheOriginalAuthorOfForwardedMessages) {
  using telebezel::runtime::decorate_sender;
  using telebezel::runtime::message_projection;
  const auto forwarded = [](td_api::object_ptr<td_api::MessageOrigin> origin) {
    td_api::message message;
    message.id_ = 1;
    message.chat_id_ = 5;
    message.is_outgoing_ = true;
    message.sender_id_ = td_api::make_object<td_api::messageSenderUser>(5);
    message.forward_info_ = td_api::make_object<td_api::messageForwardInfo>();
    message.forward_info_->origin_ = std::move(origin);
    return message_projection(message);
  };
  telebezel::runtime::Account account;
  account.sender_names["user:7"] = "Ada";
  account.sender_names["chat:-1009"] = "News";
  auto user = forwarded(td_api::make_object<td_api::messageOriginUser>(7));
  decorate_sender(account, user);
  ASSERT_EQ(user["forward_from"].value("name", ""), "Ada");
  auto unknown = forwarded(td_api::make_object<td_api::messageOriginUser>(8));
  decorate_sender(account, unknown);
  ASSERT_TRUE(unknown["forward_from"]["name"].is_null());
  ASSERT_EQ(unknown["forward_from"].value("fallback", ""), "User 8");
  auto hidden = forwarded(td_api::make_object<td_api::messageOriginHiddenUser>("Boris"));
  decorate_sender(account, hidden);
  ASSERT_EQ(hidden["forward_from"].value("name", ""), "Boris");
  auto channel = forwarded(td_api::make_object<td_api::messageOriginChannel>(-1009, 3, "Editor"));
  decorate_sender(account, channel);
  ASSERT_EQ(channel["forward_from"].value("name", ""), "News");
  ASSERT_EQ(channel["forward_from"].value("signature", ""), "Editor");
  td_api::message plain;
  plain.id_ = 2;
  plain.chat_id_ = 5;
  ASSERT_TRUE(message_projection(plain)["forward_from"].is_null());
  account.sender_names["user:5"] = "Me";
  account.messages[{5, 1}] = forwarded(td_api::make_object<td_api::messageOriginUser>(7));
  td_api::message answer;
  answer.id_ = 3;
  answer.chat_id_ = 5;
  answer.sender_id_ = td_api::make_object<td_api::messageSenderUser>(5);
  answer.reply_to_ = td_api::make_object<td_api::messageReplyToMessage>();
  static_cast<td_api::messageReplyToMessage &>(*answer.reply_to_).chat_id_ = 5;
  static_cast<td_api::messageReplyToMessage &>(*answer.reply_to_).message_id_ = 1;
  auto quoted = message_projection(answer);
  decorate_sender(account, quoted);
  ASSERT_EQ(quoted["reply_to"].value("sender_name", ""), "Ada");
}

TEST(MessageContentTest, KeepsCaptionsAndNamesContentKinds) {
  using telebezel::runtime::message_content;
  const auto caption = [](const std::string &text) {
    auto result = td_api::make_object<td_api::formattedText>();
    result->text_ = text;
    return result;
  };
  auto photo = td_api::make_object<td_api::messagePhoto>();
  photo->caption_ = caption("Photo caption");
  const auto photo_json = message_content(photo.get());
  ASSERT_EQ(photo_json.value("kind", ""), "photo");
  ASSERT_EQ(photo_json.value("text", ""), "Photo caption");
  ASSERT_EQ(photo_json.value("fallback_key", ""), "message.photo");
  auto voice = td_api::make_object<td_api::messageVoiceNote>();
  voice->voice_note_ = td_api::make_object<td_api::voiceNote>();
  voice->voice_note_->duration_ = 14;
  voice->caption_ = caption("Voice caption");
  const auto voice_json = message_content(voice.get());
  ASSERT_EQ(voice_json.value("kind", ""), "voice_note");
  ASSERT_EQ(voice_json.value("duration", 0), 14);
  ASSERT_EQ(voice_json.value("text", ""), "Voice caption");
  auto sticker = td_api::make_object<td_api::messageSticker>();
  sticker->sticker_ = td_api::make_object<td_api::sticker>();
  sticker->sticker_->emoji_ = "\xF0\x9F\x98\x80";
  const auto sticker_json = message_content(sticker.get());
  ASSERT_EQ(sticker_json.value("kind", ""), "sticker");
  ASSERT_EQ(sticker_json.value("emoji", ""), "\xF0\x9F\x98\x80");
  ASSERT_FALSE(sticker_json.contains("text"));
  auto document = td_api::make_object<td_api::messageDocument>();
  document->document_ = td_api::make_object<td_api::document>();
  document->document_->file_name_ = "report.pdf";
  const auto document_json = message_content(document.get());
  ASSERT_EQ(document_json.value("kind", ""), "document");
  ASSERT_EQ(document_json.value("title", ""), "report.pdf");
  auto poll = td_api::make_object<td_api::messagePoll>();
  poll->poll_ = td_api::make_object<td_api::poll>();
  poll->poll_->question_ = caption("Lunch?");
  ASSERT_EQ(message_content(poll.get()).value("text", ""), "Lunch?");
  auto title = td_api::make_object<td_api::messageChatChangeTitle>("New title");
  const auto title_json = message_content(title.get());
  ASSERT_EQ(title_json.value("kind", ""), "service");
  ASSERT_EQ(title_json.value("action", ""), "title_changed");
  ASSERT_EQ(title_json.value("title", ""), "New title");
  auto empty_caption = td_api::make_object<td_api::messageAnimation>();
  empty_caption->caption_ = caption("");
  ASSERT_FALSE(message_content(empty_caption.get()).contains("text"));
  auto gift = td_api::make_object<td_api::messageGiftedPremium>();
  const auto gift_json = message_content(gift.get());
  ASSERT_EQ(gift_json.value("kind", ""), "unsupported");
  ASSERT_EQ(gift_json.value("fallback_key", ""), "message.unsupported");
  ASSERT_EQ(message_content(nullptr).value("kind", ""), "unsupported");
}

class RuntimeTest : public ::testing::Test {
protected:
  std::filesystem::path root;
  telebezel::Config config;
  std::unique_ptr<telebezel::Registry> registry;
  FakeTransport *transport = nullptr;
  std::unique_ptr<telebezel::TdRuntime> runtime;
  const std::string first = "00112233-4455-4677-8899-aabbccddeeff";
  const std::string second = "10112233-4455-4677-8899-aabbccddeeff";
  const std::string third = "40112233-4455-4677-8899-aabbccddeeff";
  const std::string interrupted_logout = "50112233-4455-4677-8899-aabbccddeeff";
  const std::string interrupted_remove = "60112233-4455-4677-8899-aabbccddeeff";
  const std::string missing_proxy = "70112233-4455-4677-8899-aabbccddeeff";
  const std::string generation = "11112233-4455-4677-8899-aabbccddeeff";
  nlohmann::json command(const std::string &uuid) const {
    return {{"uuid", uuid},
            {"generation", generation},
            {"revision", 1},
            {"mode", "create"},
            {"operation_id", nullptr},
            {"lifecycle", "provisioning"},
            {"proxy", {{"id", "51112233-4455-4677-8899-aabbccddeeff"}, {"mode", "direct"}, {"http_only", false}}}};
  }
  void SetUp() override {
    root = std::filesystem::temp_directory_path() / ("telebezel-runtime-" + telebezel::make_request_id());
    std::filesystem::create_directories(root);
    config.data_directory = (root / "volume").string();
    config.master_key_file = (root / "master-key").string();
    {
      std::ofstream key(config.master_key_file);
      key << std::string(64, 'a');
    }
    std::filesystem::permissions(config.master_key_file,
                                 std::filesystem::perms::owner_read | std::filesystem::perms::owner_write,
                                 std::filesystem::perm_options::replace);
    config.telegram_api_id = 12345;
    config.telegram_api_hash = "test-api-hash";
    registry = std::make_unique<telebezel::Registry>(config.data_directory, config.master_key_file);
    registry->open();
    auto fake = std::make_unique<FakeTransport>();
    transport = fake.get();
    runtime = std::make_unique<telebezel::TdRuntime>(config, *registry, std::move(fake));
    runtime->start();
    ASSERT_TRUE(runtime->reconcile(first, command(first)).value("runtime_available", false));
    ASSERT_TRUE(runtime->reconcile(second, command(second)).value("runtime_available", false));
  }
  void TearDown() override {
    runtime.reset();
    registry.reset();
    std::filesystem::remove_all(root);
  }
};
TEST_F(RuntimeTest, MultiAccountReadsAndInterests) {
  ASSERT_TRUE((runtime->reconcile(first, command(first)).value("runtime_available", false)));
  ASSERT_TRUE((runtime->reconcile(second, command(second)).value("runtime_available", false)));
  ASSERT_TRUE(
      (runtime
           ->ping_proxy(first, {{"mode", "mtproto"}, {"host", "proxy.example"}, {"port", 443}, {"secret", "dd-secret"}})
           .value("latency_ms", 0) == 125));
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  auto projected_chat = td_api::make_object<td_api::chat>();
  projected_chat->id_ = 42;
  projected_chat->title_ = "Projection test";
  projected_chat->type_ = td_api::make_object<td_api::chatTypePrivate>(7);
  projected_chat->positions_.push_back(
      td_api::make_object<td_api::chatPosition>(td_api::make_object<td_api::chatListMain>(), 100, true, nullptr));
  transport->emit_update(1, td_api::make_object<td_api::updateNewChat>(std::move(projected_chat)));
  wait_until([&] { return runtime->chats(first, "main", 20, "")["items"].size() == 1; });
  const auto initial_cursor = runtime->chats(first, "main", 20, "").value("updates_cursor", "");
  transport->emit_update(1, td_api::make_object<td_api::updateChatTitle>(42, "Renamed"));
  wait_until([&] { return item_field(runtime->chat(first, 42), "title") == "Renamed"; });
  ASSERT_TRUE((runtime->updates(first, initial_cursor, 100)["items"].size() == 1));
  const std::string device = "80112233-4455-4677-8899-aabbccddeeff";
  const std::string view = "90112233-4455-4677-8899-aabbccddeeff";
  ASSERT_TRUE((runtime->set_interest(first, 42, "device:" + device + ":" + view + ":42", true).value("active", false)));
  ASSERT_TRUE((runtime->release_interests("device", device).value("released", 0) == 1));
  const auto sent = transport->sent();
  ASSERT_TRUE((sent.size() >= 2));
  ASSERT_TRUE((sent[0].second == td_api::setNetworkType::ID));
  ASSERT_TRUE((sent[1].second == td_api::setTdlibParameters::ID));
  auto conflicting = command(first);
  conflicting["proxy"]["id"] = "61112233-4455-4677-8899-aabbccddeeff";
  ASSERT_TRUE((runtime->reconcile(first, conflicting).value("code", "") == "operation.conflict"));
  const auto snapshots = runtime->snapshots({first, second});
  ASSERT_TRUE((snapshots["accounts"].size() == 2));
}

// An openChat TDLib never answered is undecided, not a refusal.
TEST_F(RuntimeTest, ConcurrentLeaseOpenSharesUnknownOutcome) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  transport->queue_response(td_api::openChat::ID, nullptr);
  std::latch start(2);
  const auto acquire = [&](const std::string &key) {
    start.count_down();
    start.wait();
    return runtime->set_interest(first, 42, key, true);
  };
  auto first_request = std::async(std::launch::async, acquire, "device:one:view:42");
  auto second_request = std::async(std::launch::async, acquire, "device:two:view:42");
  ASSERT_EQ(first_request.get().value("code", ""), "operation.outcome_unknown");
  ASSERT_EQ(second_request.get().value("code", ""), "operation.outcome_unknown");
  const auto sent = transport->sent();
  ASSERT_EQ(
      std::count_if(sent.begin(), sent.end(), [](const auto &item) { return item.second == td_api::openChat::ID; }), 1);
}

// If the openChat did land, dropping the interest must still close the chat.
TEST_F(RuntimeTest, UnknownOpenOutcomeStillClosesTheChat) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  transport->queue_response(td_api::openChat::ID, nullptr);
  const std::string device = "80112233-4455-4677-8899-aabbccddeeff";
  const std::string view = "90112233-4455-4677-8899-aabbccddeeff";
  const auto key = "device:" + device + ":" + view + ":42";
  ASSERT_EQ(runtime->set_interest(first, 42, key, true).value("code", ""), "operation.outcome_unknown");
  ASSERT_EQ(runtime->release_interests("device", device).value("released", 0), 1);
  wait_until(
      [&] {
        const auto sent = transport->sent();
        return std::count_if(sent.begin(), sent.end(),
                             [](const auto &item) { return item.second == td_api::closeChat::ID; }) == 1;
      },
      600);
}

TEST_F(RuntimeTest, ChatCursorTracksOrderAcrossMoreThanFiftyChats) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  for (std::int64_t id = 1; id <= 75; ++id) {
    auto chat = td_api::make_object<td_api::chat>();
    chat->id_ = id;
    chat->title_ = "Chat " + std::to_string(id);
    chat->type_ = td_api::make_object<td_api::chatTypePrivate>(id);
    chat->positions_.push_back(td_api::make_object<td_api::chatPosition>(td_api::make_object<td_api::chatListMain>(),
                                                                         1000 - id, false, nullptr));
    transport->emit_update(1, td_api::make_object<td_api::updateNewChat>(std::move(chat)));
  }
  wait_until([&] { return runtime->chat(first, 75).contains("item"); });
  const auto first_page = runtime->chats(first, "main", 50, "");
  ASSERT_TRUE(first_page.value("has_more", false));
  const auto cursor = first_page.value("next_cursor", "");
  ASSERT_FALSE(cursor.empty());
  const auto second_page = runtime->chats(first, "main", 50, cursor);
  ASSERT_EQ(second_page["items"].size(), 25);
  transport->emit_update(1, td_api::make_object<td_api::updateChatPosition>(
                                75, td_api::make_object<td_api::chatPosition>(
                                        td_api::make_object<td_api::chatListMain>(), 2000, false, nullptr)));
  wait_until([&] { return runtime->chats(first, "main", 50, cursor).value("code", "") == "sync.resync_required"; });
}

// loadChats appends chats below the tail of the list. Those arrivals must not
// invalidate a cursor that was issued for a page above them, or paging never
// gets past the first page.
TEST_F(RuntimeTest, ChatPaginationSurvivesChatsArrivingThroughLoadChats) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  transport->script_chat_pagination(200, 25);
  std::set<std::string> seen;
  std::string cursor;
  for (int page = 0; page < 40; ++page) {
    const auto result = runtime->chats(first, "main", 20, cursor);
    ASSERT_FALSE(result.contains("code")) << result.dump();
    for (const auto &item : result["items"])
      seen.insert(item.value("id", ""));
    cursor = nullable(result, "next_cursor");
    if (cursor.empty())
      break;
  }
  ASSERT_EQ(seen.size(), 200U);
  ASSERT_TRUE(cursor.empty());
}

// Archive movement leaves a main-list cursor alone; a move above the cursor
// boundary invalidates it.
TEST_F(RuntimeTest, ChatCursorSeparatesListsAndDetectsReordering) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  for (std::int64_t id = 1; id <= 40; ++id) {
    auto chat = td_api::make_object<td_api::chat>();
    chat->id_ = id;
    chat->title_ = "Chat " + std::to_string(id);
    chat->type_ = td_api::make_object<td_api::chatTypePrivate>(id);
    chat->positions_.push_back(td_api::make_object<td_api::chatPosition>(td_api::make_object<td_api::chatListMain>(),
                                                                         1000 - id, false, nullptr));
    transport->emit_update(1, td_api::make_object<td_api::updateNewChat>(std::move(chat)));
  }
  wait_until([&] { return runtime->chats(first, "main", 20, "")["items"].size() == 20; });
  const auto cursor = runtime->chats(first, "main", 20, "").value("next_cursor", "");
  ASSERT_FALSE(cursor.empty());
  auto archived = td_api::make_object<td_api::chat>();
  archived->id_ = 500;
  archived->title_ = "Archived";
  archived->type_ = td_api::make_object<td_api::chatTypePrivate>(500);
  archived->positions_.push_back(
      td_api::make_object<td_api::chatPosition>(td_api::make_object<td_api::chatListArchive>(), 5000, false, nullptr));
  transport->emit_update(1, td_api::make_object<td_api::updateNewChat>(std::move(archived)));
  wait_until([&] { return runtime->chat(first, 500).contains("item"); });
  ASSERT_EQ(runtime->chats(first, "main", 20, cursor)["items"].size(), 20U);
  transport->emit_update(1, td_api::make_object<td_api::updateChatPosition>(
                                40, td_api::make_object<td_api::chatPosition>(
                                        td_api::make_object<td_api::chatListMain>(), 9000, false, nullptr)));
  wait_until([&] { return runtime->chats(first, "main", 20, cursor).value("code", "") == "sync.resync_required"; });
}

// The background refresh uses the same page definition as the local read: the
// anchor is excluded, so a limit of one still asks for two messages.
TEST_F(RuntimeTest, BackgroundRefreshExcludesTheAnchorLikeTheLocalRead) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  const auto message = [](std::int64_t id) {
    auto item = td_api::make_object<td_api::message>();
    item->id_ = id;
    item->chat_id_ = 42;
    item->sender_id_ = td_api::make_object<td_api::messageSenderUser>(7);
    return item;
  };
  const auto history = [&](std::initializer_list<std::int64_t> ids) {
    auto result = td_api::make_object<td_api::messages>();
    for (const auto id : ids)
      result->messages_.push_back(message(id));
    return result;
  };
  const auto refreshed = [&](std::int64_t anchor) {
    const auto requests = transport->history_requests();
    return std::any_of(requests.begin(), requests.end(),
                       [anchor](const auto &item) { return !item.only_local && item.from_message_id == anchor; });
  };
  transport->queue_response(td_api::getChatHistory::ID, history({100}));
  transport->queue_response(td_api::getChatHistory::ID, history({100}));
  const auto cursor = nullable(runtime->messages(first, 42, 1, ""), "next_cursor");
  ASSERT_FALSE(cursor.empty());
  wait_until([&] { return refreshed(0); }, 400);
  transport->queue_response(td_api::getChatHistory::ID, history({100}));
  transport->queue_response(td_api::getChatHistory::ID, history({100, 99}));
  ASSERT_TRUE(runtime->messages(first, 42, 1, cursor)["items"].empty());
  wait_until([&] { return refreshed(100); }, 400);
  const auto requests = transport->history_requests();
  const auto refresh = std::find_if(requests.begin(), requests.end(),
                                    [](const auto &item) { return !item.only_local && item.from_message_id == 100; });
  ASSERT_NE(refresh, requests.end());
  ASSERT_EQ(refresh->limit, 2) << "the refresh gave the anchor's own slot away";
  wait_until([&] { return item_field(runtime->message(first, 42, 99), "id") == "99"; }, 400);
}

// Reading the same unchanged message again must not append journal entries, or
// a client polling updates drives an endless event/GET loop.
TEST_F(RuntimeTest, RefreshWithoutChangesDoesNotGrowTheJournal) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  const auto message = [](const std::string &text) {
    auto item = td_api::make_object<td_api::message>();
    item->id_ = 77;
    item->chat_id_ = 42;
    item->sender_id_ = td_api::make_object<td_api::messageSenderUser>(7);
    auto content = td_api::make_object<td_api::messageText>();
    content->text_ = td_api::make_object<td_api::formattedText>();
    content->text_->text_ = text;
    item->content_ = std::move(content);
    return item;
  };
  transport->queue_response(td_api::getMessageLocally::ID, message("Hello"));
  transport->queue_response(td_api::getMessage::ID, message("Hello"));
  const auto cursor = nullable(runtime->message(first, 42, 77), "updates_cursor");
  ASSERT_FALSE(cursor.empty());
  for (int attempt = 0; attempt < 5; ++attempt) {
    ASSERT_EQ(runtime->message(first, 42, 77)["item"].value("id", ""), "77");
    std::this_thread::sleep_for(std::chrono::milliseconds(20));
  }
  wait_until([&] { return transport->pending_responses() == 0; }, 400);
  ASSERT_TRUE(runtime->updates(first, cursor, 100)["items"].empty()) << "an unchanged refresh published a change";
  std::this_thread::sleep_for(std::chrono::seconds(6));
  transport->queue_response(td_api::getMessage::ID, message("Edited"));
  runtime->message(first, 42, 77);
  wait_until([&] { return !runtime->updates(first, cursor, 100)["items"].empty(); }, 400);
  ASSERT_EQ(runtime->message(first, 42, 77)["item"]["content"].value("text", ""), "Edited");
}

namespace media_fixture {
td_api::object_ptr<td_api::file> file(std::int32_t id, std::int64_t size, bool completed, bool active) {
  auto value = td_api::make_object<td_api::file>();
  value->id_ = id;
  value->size_ = size;
  value->local_ = td_api::make_object<td_api::localFile>();
  value->local_->is_downloading_completed_ = completed;
  value->local_->is_downloading_active_ = active;
  value->local_->downloaded_size_ = completed ? size : 0;
  value->remote_ = td_api::make_object<td_api::remoteFile>();
  value->remote_->unique_id_ = "unique-" + std::to_string(id);
  return value;
}
td_api::object_ptr<td_api::photoSize> size(std::int32_t file_id, std::int32_t width, std::int32_t height,
                                           std::int64_t bytes) {
  auto value = td_api::make_object<td_api::photoSize>();
  value->type_ = "x";
  value->photo_ = file(file_id, bytes, false, false);
  value->width_ = width;
  value->height_ = height;
  return value;
}
td_api::object_ptr<td_api::message> photo(std::int64_t id, std::int64_t album = 0, bool spoiler = false) {
  auto message = td_api::make_object<td_api::message>();
  message->id_ = id;
  message->chat_id_ = 42;
  message->media_album_id_ = album;
  auto content = td_api::make_object<td_api::messagePhoto>();
  content->photo_ = td_api::make_object<td_api::photo>();
  content->photo_->sizes_.push_back(size(static_cast<std::int32_t>(id * 10 + 1), 90, 67, 900));
  content->photo_->sizes_.push_back(size(static_cast<std::int32_t>(id * 10 + 2), 320, 240, 4));
  content->photo_->sizes_.push_back(size(static_cast<std::int32_t>(id * 10 + 3), 1280, 960, 90000));
  content->has_spoiler_ = spoiler;
  message->content_ = std::move(content);
  return message;
}
td_api::object_ptr<td_api::photo> sizes(std::int32_t base) {
  auto value = td_api::make_object<td_api::photo>();
  value->sizes_.push_back(size(base + 1, 90, 67, 900));
  value->sizes_.push_back(size(base + 2, 320, 240, 4));
  return value;
}
td_api::object_ptr<td_api::video> video(std::int32_t file_id) {
  auto value = td_api::make_object<td_api::video>();
  value->thumbnail_ = td_api::make_object<td_api::thumbnail>(td_api::make_object<td_api::thumbnailFormatJpeg>(), 320,
                                                             180, file(file_id, 4, false, false));
  return value;
}
td_api::object_ptr<td_api::message> carousel(std::int64_t id) {
  std::vector<td_api::object_ptr<td_api::LinkPreviewAlbumMedia>> media;
  media.push_back(td_api::make_object<td_api::linkPreviewAlbumMediaPhoto>(sizes(710)));
  media.push_back(td_api::make_object<td_api::linkPreviewAlbumMediaVideo>(video(720)));
  media.push_back(td_api::make_object<td_api::linkPreviewAlbumMediaPhoto>(sizes(730)));
  auto preview = td_api::make_object<td_api::linkPreview>();
  preview->url_ = "https://t.me/news/1";
  preview->type_ = td_api::make_object<td_api::linkPreviewTypeAlbum>(std::move(media), "");
  auto message = td_api::make_object<td_api::message>();
  message->id_ = id;
  message->chat_id_ = 42;
  message->content_ = td_api::make_object<td_api::messageText>(
      td_api::make_object<td_api::formattedText>("https://t.me/news/1",
                                                 std::vector<td_api::object_ptr<td_api::textEntity>>{}),
      std::move(preview), nullptr);
  return message;
}
td_api::object_ptr<td_api::message> paid(std::int64_t id) {
  std::vector<td_api::object_ptr<td_api::PaidMedia>> media;
  media.push_back(td_api::make_object<td_api::paidMediaPreview>(1280, 960, 0, nullptr));
  media.push_back(td_api::make_object<td_api::paidMediaPhoto>(sizes(810), nullptr));
  auto message = td_api::make_object<td_api::message>();
  message->id_ = id;
  message->chat_id_ = 42;
  message->content_ = td_api::make_object<td_api::messagePaidMedia>(
      5, std::move(media),
      td_api::make_object<td_api::formattedText>("", std::vector<td_api::object_ptr<td_api::textEntity>>{}), false);
  return message;
}
} // namespace media_fixture

TEST_F(RuntimeTest, MediaDownloadsAsynchronouslyAndRetriesAfterAFailure) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  const auto ask = [&](td_api::object_ptr<td_api::file> current) {
    transport->queue_response(td_api::getMessageLocally::ID, media_fixture::photo(55));
    transport->queue_response(td_api::getFile::ID, std::move(current));
    return runtime->media(first, 42, 55, 0, 260, false, false);
  };
  transport->queue_response(td_api::downloadFile::ID, media_fixture::file(552, 4, false, true));
  auto result = ask(media_fixture::file(552, 4, false, false));
  ASSERT_EQ(result.value("state", ""), "downloading");
  ASSERT_EQ(result.value("retry_after", 0), 1);
  ASSERT_EQ(result["source"].value("width", 0), 320) << "the smallest size that covers the watch is chosen";
  ASSERT_EQ(result["source"].value("unique_id", ""), "unique-552");
  ASSERT_FALSE(result.contains("bytes_base64"));
  const auto downloads = [&] {
    const auto sent = transport->sent();
    return std::count_if(sent.begin(), sent.end(),
                         [](const auto &item) { return item.second == td_api::downloadFile::ID; });
  };
  ASSERT_EQ(downloads(), 1);
  ASSERT_EQ(ask(media_fixture::file(552, 4, false, true)).value("state", ""), "downloading");
  ASSERT_EQ(downloads(), 1) << "a running download is not started again";
  result = ask(media_fixture::file(552, 4, false, false));
  ASSERT_EQ(result.value("state", ""), "downloading") << "a stopped download backs off";
  ASSERT_EQ(downloads(), 1);
  std::this_thread::sleep_for(std::chrono::milliseconds(2100));
  transport->queue_response(td_api::downloadFile::ID, media_fixture::file(552, 4, false, true));
  ASSERT_EQ(ask(media_fixture::file(552, 4, false, false)).value("state", ""), "downloading");
  ASSERT_EQ(downloads(), 2) << "the download is retried after its backoff";
  ASSERT_EQ(ask(media_fixture::file(552, 4, true, false)).value("state", ""), "ready");
  ASSERT_EQ(runtime->media(first, 42, 55, 0, 260, false, false).value("code", ""), "message.cache_miss");
}

TEST_F(RuntimeTest, MediaServesAlbumItemsSpoilersRestrictionsAndBytes) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  const auto album = [] {
    auto history = td_api::make_object<td_api::messages>();
    history->messages_.push_back(media_fixture::photo(58, 7, true));
    history->messages_.push_back(media_fixture::photo(57, 7));
    history->messages_.push_back(media_fixture::photo(56, 8));
    history->messages_.push_back(media_fixture::photo(55, 7));
    return history;
  };
  transport->queue_response(td_api::getMessageLocally::ID, media_fixture::photo(57, 7));
  transport->queue_response(td_api::getChatHistory::ID, album());
  auto result = runtime->media(first, 42, 57, 2, 260, false, true);
  ASSERT_EQ(result.value("count", 0), 3);
  ASSERT_EQ(result.value("item_message_id", ""), "58");
  ASSERT_EQ(result.value("state", ""), "spoiler");
  ASSERT_TRUE(result.value("has_spoiler", false));
  ASSERT_FALSE(result.contains("source")) << "a hidden spoiler does not reveal its file";

  transport->queue_response(td_api::getMessageLocally::ID, media_fixture::photo(57, 7));
  transport->queue_response(td_api::getChatHistory::ID, album());
  transport->queue_response(td_api::getFile::ID, media_fixture::file(582, 4, true, false));
  auto bytes = td_api::make_object<td_api::data>();
  bytes->data_ = "test";
  transport->queue_response(td_api::readFilePart::ID, std::move(bytes));
  result = runtime->media(first, 42, 57, 2, 260, true, true);
  ASSERT_EQ(result.value("state", ""), "ready");
  ASSERT_EQ(result.value("bytes_base64", ""), "dGVzdA==");
  ASSERT_FALSE(result["fence"].value("runtime_epoch", "").empty());
  ASSERT_EQ(result["source"].value("kind", ""), "photo");

  transport->queue_response(td_api::getMessageLocally::ID, media_fixture::photo(57, 7));
  transport->queue_response(td_api::getChatHistory::ID, album());
  ASSERT_EQ(runtime->media(first, 42, 57, 3, 260, false, false).value("code", ""), "request.invalid");

  auto secret = media_fixture::photo(60);
  static_cast<td_api::messagePhoto &>(*secret->content_).is_secret_ = true;
  transport->queue_response(td_api::getMessageLocally::ID, std::move(secret));
  ASSERT_EQ(runtime->media(first, 42, 60, 0, 260, true, true).value("state", ""), "restricted");
  auto timed = media_fixture::photo(61);
  timed->self_destruct_type_ = td_api::make_object<td_api::messageSelfDestructTypeImmediately>();
  transport->queue_response(td_api::getMessageLocally::ID, std::move(timed));
  ASSERT_EQ(runtime->media(first, 42, 61, 0, 260, true, true).value("state", ""), "restricted");
  auto text = td_api::make_object<td_api::message>();
  text->id_ = 62;
  text->chat_id_ = 42;
  text->content_ = td_api::make_object<td_api::messageText>(
      td_api::make_object<td_api::formattedText>("hi", std::vector<td_api::object_ptr<td_api::textEntity>>{}), nullptr,
      nullptr);
  transport->queue_response(td_api::getMessageLocally::ID, std::move(text));
  ASSERT_EQ(runtime->media(first, 42, 62, 0, 260, false, false).value("state", ""), "none");
  const auto sent = transport->sent();
  ASSERT_EQ(std::count_if(sent.begin(), sent.end(),
                          [](const auto &item) { return item.second == td_api::openMessageContent::ID; }),
            0);
  ASSERT_EQ(
      std::count_if(sent.begin(), sent.end(), [](const auto &item) { return item.second == td_api::viewMessages::ID; }),
      0);
}

TEST_F(RuntimeTest, MediaServesItemsInsideOneMessage) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  const auto projected = telebezel::runtime::message_projection(*media_fixture::carousel(70));
  ASSERT_EQ(projected["content"].value("kind", ""), "text");
  ASSERT_EQ(projected["content"]["media"].value("type", ""), "photo");
  ASSERT_EQ(projected["content"]["media"].value("count", 0), 3)
      << "a link preview carousel is one message with three items";
  const auto ask = [&](td_api::object_ptr<td_api::message> message, std::size_t index, std::int32_t file_id) {
    transport->queue_response(td_api::getMessageLocally::ID, std::move(message));
    if (file_id != 0) {
      transport->queue_response(td_api::getFile::ID, media_fixture::file(file_id, 4, false, false));
      transport->queue_response(td_api::downloadFile::ID, media_fixture::file(file_id, 4, false, true));
    }
    return runtime->media(first, 42, 70, index, 260, false, false);
  };
  auto result = ask(media_fixture::carousel(70), 1, 720);
  ASSERT_EQ(result.value("count", 0), 3);
  ASSERT_EQ(result.value("index", 9), 1);
  ASSERT_EQ(result.value("item_message_id", ""), "70");
  ASSERT_EQ(result["source"].value("kind", ""), "thumbnail") << "a video in the carousel shows its JPEG frame";
  result = ask(media_fixture::carousel(70), 2, 732);
  ASSERT_EQ(result["source"].value("unique_id", ""), "unique-732");
  ASSERT_EQ(ask(media_fixture::carousel(70), 3, 0).value("code", ""), "request.invalid");
  const auto sent = transport->sent();
  ASSERT_EQ(std::count_if(sent.begin(), sent.end(),
                          [](const auto &item) { return item.second == td_api::getChatHistory::ID; }),
            0)
      << "items inside one message need no album lookup";

  ASSERT_EQ(ask(media_fixture::paid(70), 0, 0).value("state", ""), "restricted") << "unpaid media stays closed";
  result = ask(media_fixture::paid(70), 1, 812);
  ASSERT_EQ(result.value("count", 0), 2);
  ASSERT_EQ(result.value("state", ""), "downloading") << "purchased paid media is shown";
  ASSERT_EQ(result["source"].value("unique_id", ""), "unique-812");
  const auto paid = telebezel::runtime::message_projection(*media_fixture::paid(70));
  ASSERT_EQ(paid["content"]["media"].value("restriction", ""), "paid");
  ASSERT_EQ(paid["content"]["media"].value("count", 0), 2);
}

TEST_F(RuntimeTest, HistoryProjectsMediaWithoutFileIdentifiers) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  auto history = td_api::make_object<td_api::messages>();
  auto post = media_fixture::photo(70, 12345, true);
  post->is_channel_post_ = true;
  history->messages_.push_back(std::move(post));
  transport->queue_response(td_api::getChatHistory::ID, std::move(history));
  const auto page = runtime->messages(first, 42, 1, "");
  const auto &item = page["items"][0];
  ASSERT_TRUE(item.value("is_channel_post", false));
  const auto &media = item["content"]["media"];
  ASSERT_EQ(media.value("type", ""), "photo");
  ASSERT_EQ(media.value("width", 0), 1280);
  ASSERT_EQ(media.value("height", 0), 960);
  ASSERT_TRUE(media.value("has_spoiler", false));
  ASSERT_EQ(media.value("album_id", ""), "12345");
  ASSERT_TRUE(media["restriction"].is_null());
  ASSERT_EQ(item["content"].dump().find("unique"), std::string::npos) << "file identities never leave the adapter";
  ASSERT_FALSE(item["content"].contains("preview_id"));
}

TEST_F(RuntimeTest, ChatListRequiresAuthorizationAndNamesLastSender) {
  ASSERT_EQ(runtime->chats(first, "main", 20, "").value("code", ""), "authorization.invalid_state");
  ASSERT_EQ(runtime->chats(first, "main", 20, "").value("status", 0), 409);
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  auto user = td_api::make_object<td_api::user>();
  user->id_ = 7;
  user->first_name_ = "Ada";
  user->last_name_ = "Lovelace";
  transport->emit_update(1, td_api::make_object<td_api::updateUser>(std::move(user)));
  auto chat = td_api::make_object<td_api::chat>();
  chat->id_ = 42;
  chat->title_ = "Group";
  chat->type_ = td_api::make_object<td_api::chatTypeBasicGroup>(5);
  chat->positions_.push_back(
      td_api::make_object<td_api::chatPosition>(td_api::make_object<td_api::chatListMain>(), 100, false, nullptr));
  chat->last_message_ = td_api::make_object<td_api::message>();
  chat->last_message_->id_ = 10;
  chat->last_message_->chat_id_ = 42;
  chat->last_message_->sender_id_ = td_api::make_object<td_api::messageSenderUser>(7);
  transport->emit_update(1, td_api::make_object<td_api::updateNewChat>(std::move(chat)));
  wait_until([&] { return runtime->chats(first, "main", 20, "")["items"].size() == 1; });
  const auto page = runtime->chats(first, "main", 20, "");
  ASSERT_EQ(page["items"][0]["last_message"]["sender"].value("name", ""), "Ada Lovelace");
}

TEST_F(RuntimeTest, ChatPagesCarryUnmutedUnreadCountersPerList) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  transport->emit_update(1, td_api::make_object<td_api::updateUnreadChatCount>(
                                td_api::make_object<td_api::chatListMain>(), 9, 5, 3, 1, 0));
  transport->emit_update(
      1, td_api::make_object<td_api::updateUnreadMessageCount>(td_api::make_object<td_api::chatListMain>(), 40, 12));
  transport->emit_update(1, td_api::make_object<td_api::updateUnreadChatCount>(
                                td_api::make_object<td_api::chatListArchive>(), 4, 2, 1, 0, 0));
  transport->emit_update(
      1, td_api::make_object<td_api::updateUnreadMessageCount>(td_api::make_object<td_api::chatListArchive>(), 8, 2));
  wait_until([&] { return runtime->chats(first, "archive", 20, "")["unread"].value("messages", 0) == 2; });
  const auto main = runtime->chats(first, "main", 20, "");
  ASSERT_EQ(main["unread"].value("chats", 0), 3);
  ASSERT_EQ(main["unread"].value("messages", 0), 12);
  const auto archive = runtime->chats(first, "archive", 20, "");
  ASSERT_EQ(archive["unread"].value("chats", 0), 1);
  ASSERT_EQ(archive["unread"].value("messages", 0), 2);
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateWaitPhoneNumber>());
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  runtime->reconcile(first, command(first));
  wait_until([&] { return runtime->chats(first, "main", 20, "").contains("unread"); });
  ASSERT_EQ(runtime->chats(first, "main", 20, "")["unread"].value("messages", -1), 0)
      << "counters survived the end of the session";
}

TEST_F(RuntimeTest, SavedMessagesChatIsFlagged) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).contains("telegram_identity"); });
  for (const std::int64_t id : {9007199254740000LL, 42LL}) {
    auto chat = td_api::make_object<td_api::chat>();
    chat->id_ = id;
    chat->title_ = id == 42 ? "Friend" : "Ada Lovelace";
    chat->type_ = td_api::make_object<td_api::chatTypePrivate>(id);
    chat->positions_.push_back(td_api::make_object<td_api::chatPosition>(td_api::make_object<td_api::chatListMain>(),
                                                                         id == 42 ? 100 : 200, false, nullptr));
    transport->emit_update(1, td_api::make_object<td_api::updateNewChat>(std::move(chat)));
  }
  wait_until([&] { return runtime->chats(first, "main", 20, "")["items"].size() == 2; });
  const auto page = runtime->chats(first, "main", 20, "");
  ASSERT_TRUE(page["items"][0].value("is_saved_messages", false));
  ASSERT_FALSE(page["items"][1].value("is_saved_messages", true));
  ASSERT_TRUE(runtime->chat(first, 9007199254740000LL)["item"].value("is_saved_messages", false));
}

TEST_F(RuntimeTest, UpdatesReportConnectionState) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  transport->emit_update(
      1, td_api::make_object<td_api::updateConnectionState>(td_api::make_object<td_api::connectionStateUpdating>()));
  wait_until([&] { return runtime->updates(first, "", 100).value("connection", "") == "updating"; });
  transport->emit_update(
      1, td_api::make_object<td_api::updateConnectionState>(td_api::make_object<td_api::connectionStateReady>()));
  wait_until([&] { return runtime->updates(first, "", 100).value("connection", "") == "ready"; });
  ASSERT_EQ(runtime->updates(first, "", 100).value("authorization_generation", 0), 1);
  ASSERT_EQ(runtime->chats(first, "main", 20, "").value("connection", ""), "ready");
}

namespace sync_fixture {
td_api::object_ptr<td_api::message> text(std::int64_t id, const std::string &value) {
  auto item = td_api::make_object<td_api::message>();
  item->id_ = id;
  item->chat_id_ = 42;
  item->sender_id_ = td_api::make_object<td_api::messageSenderUser>(7);
  auto content = td_api::make_object<td_api::messageText>();
  content->text_ = td_api::make_object<td_api::formattedText>();
  content->text_->text_ = value;
  item->content_ = std::move(content);
  return item;
}
td_api::object_ptr<td_api::messages> page(std::initializer_list<std::int64_t> ids) {
  auto result = td_api::make_object<td_api::messages>();
  for (const auto id : ids)
    result->messages_.push_back(text(id, "m" + std::to_string(id)));
  result->total_count_ = static_cast<std::int32_t>(ids.size());
  return result;
}
std::vector<nlohmann::json> typed(const nlohmann::json &updates, const std::string &type) {
  std::vector<nlohmann::json> found;
  for (const auto &event : updates["items"])
    if (event.value("type", "") == type)
      found.push_back(event);
  return found;
}
td_api::object_ptr<td_api::chat> chat(std::int64_t id) {
  auto value = td_api::make_object<td_api::chat>();
  value->id_ = id;
  value->title_ = "Chat";
  value->type_ = td_api::make_object<td_api::chatTypePrivate>(id);
  return value;
}
} // namespace sync_fixture

TEST_F(RuntimeTest, UnreadCountersAreJournalledOncePerBurst) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  transport->emit_update(1, td_api::make_object<td_api::updateNewChat>(sync_fixture::chat(42)));
  wait_until([&] { return runtime->chat(first, 42).contains("item"); });
  const auto cursor = runtime->updates(first, "", 100).value("cursor", "");
  for (int count = 1; count <= 3; ++count)
    transport->emit_update(1, td_api::make_object<td_api::updateUnreadMessageCount>(
                                  td_api::make_object<td_api::chatListMain>(), count * 2, count));
  transport->emit_update(
      1, td_api::make_object<td_api::updateUnreadMessageCount>(td_api::make_object<td_api::chatListMain>(), 6, 3));
  transport->emit_update(1, td_api::make_object<td_api::updateUnreadChatCount>(
                                td_api::make_object<td_api::chatListArchive>(), 4, 4, 2, 0, 0));
  wait_until([&] { return sync_fixture::typed(runtime->updates(first, cursor, 100), "unread_changed").size() == 2; });
  const auto events = sync_fixture::typed(runtime->updates(first, cursor, 100), "unread_changed");
  ASSERT_EQ(events[0].value("list", ""), "main");
  ASSERT_EQ(events[1].value("list", ""), "archive");
  ASSERT_EQ(runtime->chats(first, "main", 20, "")["unread"].value("messages", 0), 3);
}

TEST_F(RuntimeTest, FinishedDownloadsAreAnnouncedWithoutTheFile) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  const auto cursor = runtime->updates(first, "", 100).value("cursor", "");
  transport->queue_response(td_api::getMessageLocally::ID, media_fixture::photo(55));
  transport->queue_response(td_api::getFile::ID, media_fixture::file(552, 4, false, false));
  for (const auto id : {999, 552})
    transport->precede_response(td_api::downloadFile::ID,
                                td_api::make_object<td_api::updateFile>(media_fixture::file(id, 4, true, false)));
  transport->queue_response(td_api::downloadFile::ID, media_fixture::file(552, 4, true, false));
  ASSERT_EQ(runtime->media(first, 42, 55, 0, 260, false, false).value("state", ""), "downloading");
  wait_until([&] { return !sync_fixture::typed(runtime->updates(first, cursor, 100), "media_changed").empty(); });
  const auto changes = sync_fixture::typed(runtime->updates(first, cursor, 100), "media_changed");
  ASSERT_EQ(changes.size(), 1U);
  ASSERT_EQ(changes[0].value("chat_id", ""), "42");
  ASSERT_EQ(changes[0].value("message_id", ""), "55");
  ASSERT_EQ(changes[0].value("index", -1), 0);
  ASSERT_EQ(changes[0].value("state", ""), "ready");
  ASSERT_FALSE(changes[0].contains("file_id"));
  transport->emit_update(1, td_api::make_object<td_api::updateFile>(media_fixture::file(552, 4, true, false)));
  std::this_thread::sleep_for(std::chrono::milliseconds(50));
  ASSERT_EQ(sync_fixture::typed(runtime->updates(first, cursor, 100), "media_changed").size(), 1U)
      << "a file is announced once per request";
}

TEST_F(RuntimeTest, SharedFileDownloadKeepsBoundedDemands) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  const auto cursor = runtime->updates(first, "", 100).value("cursor", "");
  for (std::int64_t id = 71; id <= 90; ++id) {
    auto photo = media_fixture::photo(55);
    photo->id_ = id;
    transport->queue_response(td_api::getMessageLocally::ID, std::move(photo));
    transport->queue_response(td_api::getFile::ID, media_fixture::file(552, 4, false, id != 71));
    if (id == 71)
      transport->queue_response(td_api::downloadFile::ID, media_fixture::file(552, 4, false, true));
    ASSERT_EQ(runtime->media(first, 42, id, 0, 260, false, false).value("state", ""), "downloading");
  }
  transport->emit_update(1, td_api::make_object<td_api::updateFile>(media_fixture::file(552, 4, true, false)));
  wait_until([&] { return !sync_fixture::typed(runtime->updates(first, cursor, 100), "media_changed").empty(); });
  const auto changes = sync_fixture::typed(runtime->updates(first, cursor, 100), "media_changed");
  ASSERT_EQ(changes.size(), 16U);
  ASSERT_EQ(changes.front().value("message_id", ""), "75");
  ASSERT_EQ(changes.back().value("message_id", ""), "90");
}

TEST_F(RuntimeTest, AReadyMediaDescriptorRejectsDeletionAndSessionChanges) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  transport->emit_update(1, td_api::make_object<td_api::updateNewChat>(sync_fixture::chat(42)));
  wait_until([&] { return runtime->chat(first, 42).contains("item"); });
  const auto describe = [&](std::int64_t id, std::int32_t file_id) {
    transport->queue_response(td_api::getMessageLocally::ID, media_fixture::photo(id));
    transport->queue_response(td_api::getFile::ID, media_fixture::file(file_id, 4, true, false));
    return runtime->media(first, 42, id, 0, 260, false, false);
  };
  transport->precede_response(td_api::getFile::ID, td_api::make_object<td_api::updateDeleteMessages>(
                                                       42, std::vector<std::int64_t>{55}, true, false));
  ASSERT_EQ(describe(55, 552).value("code", ""), "message.cache_miss");
  transport->precede_response(td_api::getFile::ID, td_api::make_object<td_api::updateAuthorizationState>(
                                                       td_api::make_object<td_api::authorizationStateLoggingOut>()));
  ASSERT_EQ(describe(56, 562).value("code", ""), "sync.resync_required");
}

TEST_F(RuntimeTest, MessagesByIdReportMissingInsteadOfDeleted) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  transport->emit_update(1, td_api::make_object<td_api::updateNewChat>(sync_fixture::chat(42)));
  transport->emit_update(1, td_api::make_object<td_api::updateNewMessage>(sync_fixture::text(70, "cached")));
  wait_until([&] { return item_field(runtime->message(first, 42, 70), "id") == "70"; });
  wait_until([&] { return transport->pending_responses() == 0; }, 400);
  std::this_thread::sleep_for(std::chrono::milliseconds(100));
  const auto remote = [&] {
    const auto sent = transport->sent();
    return std::count_if(sent.begin(), sent.end(), [](const auto &item) {
      return item.second == td_api::getMessage::ID || item.second == td_api::getMessages::ID;
    });
  };
  const auto before = remote();
  transport->queue_response(td_api::getMessageLocally::ID, sync_fixture::text(71, "local"));
  transport->queue_response(td_api::getMessageLocally::ID, td_api::make_object<td_api::error>(404, "Not Found"));
  const auto result = runtime->messages_by_ids(first, 42, {70, 71, 72});
  ASSERT_EQ(result["items"].size(), 2U);
  ASSERT_EQ(result["items"][0].value("id", ""), "70");
  ASSERT_EQ(result["items"][1]["content"].value("text", ""), "local");
  ASSERT_EQ(result["missing"], nlohmann::json::array({"72"}));
  ASSERT_FALSE(result.value("partial", true));
  ASSERT_FALSE(nullable(result, "updates_cursor").empty());
  ASSERT_EQ(remote(), before) << "lookups by id never leave local storage";
}

TEST_F(RuntimeTest, MessagesByIdRespectEditsAndDeletionsOfCachedItemsDuringLookup) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  transport->emit_update(1, td_api::make_object<td_api::updateNewChat>(sync_fixture::chat(42)));
  const auto cursor = runtime->updates(first, "", 100).value("cursor", "");
  for (const auto id : {70, 71, 72})
    transport->emit_update(1, td_api::make_object<td_api::updateNewMessage>(sync_fixture::text(id, "cached")));
  wait_until([&] { return sync_fixture::typed(runtime->updates(first, cursor, 100), "message_changed").size() == 3; });
  transport->precede_response(td_api::getMessageLocally::ID, td_api::make_object<td_api::updateDeleteMessages>(
                                                                 42, std::vector<std::int64_t>{70}, true, false));
  transport->precede_response(
      td_api::getMessageLocally::ID,
      td_api::make_object<td_api::updateMessageContent>(42, 71, std::move(sync_fixture::text(71, "edit")->content_)));
  auto user = td_api::make_object<td_api::user>();
  user->id_ = 7;
  user->first_name_ = "Ada";
  transport->precede_response(td_api::getMessageLocally::ID, td_api::make_object<td_api::updateUser>(std::move(user)));
  transport->precede_response(td_api::getMessageLocally::ID, td_api::make_object<td_api::updateDeleteMessages>(
                                                                 42, std::vector<std::int64_t>{72}, false, true));
  transport->queue_response(td_api::getMessageLocally::ID, sync_fixture::text(73, "local"));
  const auto result = runtime->messages_by_ids(first, 42, {70, 71, 72, 73});
  ASSERT_EQ(result["items"].size(), 2U);
  ASSERT_EQ(result["items"][0].value("id", ""), "71");
  ASSERT_EQ(result["items"][0]["content"].value("text", ""), "edit");
  ASSERT_EQ(result["items"][0]["sender"].value("name", ""), "Ada");
  ASSERT_EQ(result["items"][1].value("id", ""), "73");
  ASSERT_EQ(result["missing"], nlohmann::json::array({"70", "72"}));
  ASSERT_TRUE(result.value("partial", false));
}

TEST_F(RuntimeTest, HistoryAnchorsOnAMessageIdOfAKnownChat) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  transport->emit_update(1, td_api::make_object<td_api::updateNewChat>(sync_fixture::chat(42)));
  wait_until([&] { return runtime->chat(first, 42).contains("item"); });
  transport->queue_response(td_api::getChatHistory::ID, sync_fixture::page({60, 59}));
  const auto older = runtime->messages(first, 42, 2, "", 61);
  ASSERT_EQ(older["items"].size(), 2U);
  ASSERT_EQ(older["items"][0].value("id", ""), "60");
  const auto requests = transport->history_requests();
  ASSERT_EQ(requests.back().from_message_id, 61);
  ASSERT_TRUE(requests.back().only_local);
  ASSERT_FALSE(nullable(older, "next_cursor").empty());
  ASSERT_EQ(runtime->messages(first, 404, 2, "", 61).value("code", ""), "chat.not_found");
}

TEST_F(RuntimeTest, AChangeAfterTheFenceThatLeftTheCacheIsNotServedStale) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  transport->emit_update(1, td_api::make_object<td_api::updateNewChat>(sync_fixture::chat(42)));
  wait_until([&] { return runtime->chat(first, 42).contains("item"); });
  auto stale = sync_fixture::page({81, 80});
  transport->precede_response(td_api::getChatHistory::ID,
                              td_api::make_object<td_api::updateMessageEdited>(42, 81, 1700000500, nullptr));
  transport->queue_response(td_api::getChatHistory::ID, std::move(stale));
  const auto page = runtime->messages(first, 42, 2, "");
  ASSERT_EQ(page["items"].size(), 1U);
  ASSERT_EQ(page["items"][0].value("id", ""), "80");
  ASSERT_TRUE(page.value("partial", false));
  ASSERT_EQ(page.value("fallback_reason", ""), "read.changed");
  ASSERT_FALSE(nullable(page, "retry_cursor").empty());
}

TEST_F(RuntimeTest, JournalPagesAndOverflowRequireResync) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  transport->emit_update(1, td_api::make_object<td_api::updateNewChat>(sync_fixture::chat(42)));
  wait_until([&] { return runtime->chat(first, 42).contains("item"); });
  const auto cursor = runtime->updates(first, "", 100).value("cursor", "");
  for (std::int64_t id = 1; id <= 150; ++id)
    transport->emit_update(1, td_api::make_object<td_api::updateNewMessage>(sync_fixture::text(id, "x")));
  wait_until([&] { return runtime->message(first, 42, 150).contains("item"); }, 400);
  const auto first_page = runtime->updates(first, cursor, 100);
  ASSERT_EQ(first_page["items"].size(), 100U);
  ASSERT_TRUE(first_page.value("has_more", false));
  const auto second_page = runtime->updates(first, first_page.value("cursor", ""), 100);
  ASSERT_EQ(second_page["items"].size(), 50U);
  ASSERT_FALSE(second_page.value("has_more", true));
  for (std::int64_t id = 151; id <= 5200; ++id)
    transport->emit_update(1, td_api::make_object<td_api::updateNewMessage>(sync_fixture::text(id, "x")));
  wait_until([&] { return runtime->updates(first, cursor, 1).value("code", "") == "sync.resync_required"; }, 2000);
  ASSERT_FALSE(runtime->updates(first, "", 100).contains("code"));
}

TEST_F(RuntimeTest, AMessageDeletedDuringAReadIsLeftOut) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  transport->emit_update(1, td_api::make_object<td_api::updateNewChat>(sync_fixture::chat(42)));
  wait_until([&] { return runtime->chat(first, 42).contains("item"); });
  transport->precede_response(td_api::getChatHistory::ID, td_api::make_object<td_api::updateDeleteMessages>(
                                                              42, std::vector<std::int64_t>{91}, true, false));
  transport->queue_response(td_api::getChatHistory::ID, sync_fixture::page({91, 90}));
  const auto page = runtime->messages(first, 42, 2, "");
  ASSERT_EQ(page["items"].size(), 1U);
  ASSERT_EQ(page["items"][0].value("id", ""), "90");
}

TEST_F(RuntimeTest, HistoryUsesLocalResultsAndInvalidatesAfterLogout) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  const auto history = [](std::initializer_list<std::int64_t> ids) {
    auto result = td_api::make_object<td_api::messages>();
    for (const auto id : ids) {
      auto item = td_api::make_object<td_api::message>();
      item->id_ = id;
      item->chat_id_ = 42;
      item->sender_id_ = td_api::make_object<td_api::messageSenderUser>(7);
      result->messages_.push_back(std::move(item));
    }
    result->total_count_ = static_cast<std::int32_t>(ids.size());
    return result;
  };
  transport->queue_response(td_api::getChatHistory::ID, history({100, 99}));
  const auto page = runtime->messages(first, 42, 1, "");
  ASSERT_EQ(page.value("source", ""), "tdlib_local");
  ASSERT_EQ(page["items"].size(), 1);
  ASSERT_EQ(page["items"][0].value("id", ""), "100");
  const auto cursor = page.value("next_cursor", "");
  ASSERT_FALSE(cursor.empty());
  auto logout = command(first);
  logout["revision"] = 2;
  logout["authorization_generation"] = 2;
  logout["lifecycle"] = "logout_pending";
  logout["operation_id"] = "81112233-4455-4677-8899-aabbccddeeff";
  logout["logout_operation_id"] = logout["operation_id"];
  ASSERT_TRUE(runtime->logout(first, logout).contains("completed"));
  ASSERT_EQ(runtime->messages(first, 42, 1, cursor).value("code", ""), "authorization.invalid_state");
}

TEST_F(RuntimeTest, HistoryFillsShortLocalPagesWithoutRepeatingAnchors) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  const auto history = [](std::initializer_list<std::int64_t> ids) {
    auto result = td_api::make_object<td_api::messages>();
    for (const auto id : ids) {
      auto item = td_api::make_object<td_api::message>();
      item->id_ = id;
      item->chat_id_ = 42;
      result->messages_.push_back(std::move(item));
    }
    result->total_count_ = static_cast<std::int32_t>(ids.size());
    return result;
  };
  transport->queue_response(td_api::getChatHistory::ID, history({100}));
  transport->queue_response(td_api::getChatHistory::ID, history({100, 99}));
  transport->queue_response(td_api::getChatHistory::ID, history({99, 98}));
  const auto page = runtime->messages(first, 42, 3, "");
  ASSERT_EQ(page["items"].size(), 3);
  ASSERT_EQ(page["items"][0].value("id", ""), "100");
  ASSERT_EQ(page["items"][1].value("id", ""), "99");
  ASSERT_EQ(page["items"][2].value("id", ""), "98");
  ASSERT_FALSE(page.value("partial", true));
}

TEST_F(RuntimeTest, ExternalAuthorizationChangePersistsGeneration) {
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_state", "") == "ready"; });
  transport->emit_state(1, td_api::make_object<td_api::authorizationStateLoggingOut>());
  wait_until([&] { return runtime->snapshot(first).value("authorization_generation", 0) == 2; });
  wait_until([&] { return registry->read(first)->authorization_generation == 2; });
  auto stale = command(first);
  stale["authorization_generation"] = 1;
  ASSERT_THROW(runtime->reconcile(first, stale), std::runtime_error);
  auto current = command(first);
  current["authorization_generation"] = 2;
  ASSERT_TRUE(runtime->reconcile(first, current).value("runtime_available", false));
  runtime->stop();
  auto restarted_transport = std::make_unique<FakeTransport>();
  transport = restarted_transport.get();
  runtime = std::make_unique<telebezel::TdRuntime>(config, *registry, std::move(restarted_transport));
  runtime->start();
  ASSERT_EQ(runtime->snapshot(first).value("authorization_generation", 0), 2);
  ASSERT_FALSE(runtime->snapshot(first).value("runtime_available", true));
}

TEST_F(RuntimeTest, AuthorizationStatesAndActions) {
  auto stale_action = command(second);
  stale_action["action"] = "submit_phone_number";
  stale_action["authorization_version"] = "stale";
  stale_action["value"] = "+15550000000";
  ASSERT_TRUE((runtime->authorization_action(second, stale_action).value("code", "") == "authorization.invalid_state"));
  const auto assert_state = [&](td_api::object_ptr<td_api::AuthorizationState> state, const std::string &expected) {
    transport->emit_state(2, std::move(state));
    wait_until([&] { return runtime->snapshot(second).value("authorization_state", "") == expected; });
  };
  const auto perform_action = [&](const std::string &action, const std::optional<std::string> &value,
                                  std::int32_t expected_function) {
    auto action_command = command(second);
    action_command["action"] = action;
    action_command["authorization_version"] =
        runtime->snapshot(second)["authorization"].value("authorization_version", "");
    if (value)
      action_command["value"] = *value;
    ASSERT_TRUE((!runtime->authorization_action(second, action_command).value("_error", false)));
    ASSERT_TRUE((transport->sent().back().second == expected_function));
  };
  assert_state(td_api::make_object<td_api::authorizationStateWaitTdlibParameters>(), "initializing");
  assert_state(td_api::make_object<td_api::authorizationStateWaitPhoneNumber>(), "awaiting_phone_number");
  perform_action("submit_phone_number", "+15550000000", td_api::setAuthenticationPhoneNumber::ID);
  perform_action("start_qr", std::nullopt, td_api::requestQrCodeAuthentication::ID);
  assert_state(td_api::make_object<td_api::authorizationStateWaitPremiumPurchase>(), "premium_purchase_required");
  assert_state(td_api::make_object<td_api::authorizationStateWaitEmailAddress>(), "awaiting_email_address");
  perform_action("submit_email_address", "a@example.test", td_api::setAuthenticationEmailAddress::ID);
  assert_state(td_api::make_object<td_api::authorizationStateWaitEmailCode>(), "awaiting_email_code");
  perform_action("submit_email_code", "001234", td_api::checkAuthenticationEmailCode::ID);
  perform_action("resend_code", std::nullopt, td_api::resendLoginEmailAddressCode::ID);
  assert_state(td_api::make_object<td_api::authorizationStateWaitRegistration>(), "registration_required");
  assert_state(td_api::make_object<td_api::authorizationStateWaitPassword>(), "awaiting_password");
  perform_action("submit_password", "password-not-logged", td_api::checkAuthenticationPassword::ID);
  assert_state(td_api::make_object<td_api::authorizationStateLoggingOut>(), "logging_out");
  assert_state(td_api::make_object<td_api::authorizationStateClosing>(), "closing");
  assert_state({}, "error");
  ASSERT_TRUE((runtime->snapshot(second).value("last_error_code", "") == "authorization.unsupported_state"));
  transport->emit_state(
      2, td_api::make_object<td_api::authorizationStateWaitCode>(td_api::make_object<td_api::authenticationCodeInfo>(
             "+15550000000", td_api::make_object<td_api::authenticationCodeTypeSms>(6),
             td_api::make_object<td_api::authenticationCodeTypeCall>(6), 0)));
  wait_until([&] { return runtime->snapshot(second).value("authorization_state", "") == "awaiting_code"; });
  auto authorization = runtime->snapshot(second)["authorization"];
  ASSERT_TRUE((authorization.value("delivery_method", "") == "sms"));
  ASSERT_TRUE((authorization.value("resend_available", false)));
  ASSERT_TRUE((std::find(authorization["allowed_actions"].begin(), authorization["allowed_actions"].end(),
                         "resend_code") != authorization["allowed_actions"].end()));
  perform_action("submit_code", "001234", td_api::checkAuthenticationCode::ID);
  auto resend = command(second);
  resend["action"] = "resend_code";
  resend["authorization_version"] = authorization["authorization_version"];
  ASSERT_TRUE((!runtime->authorization_action(second, resend).value("_error", false)));
  ASSERT_TRUE((transport->sent().back().second == td_api::resendAuthenticationCode::ID));
  transport->emit_state(2, td_api::make_object<td_api::authorizationStateWaitOtherDeviceConfirmation>("tg://login"));
  wait_until(
      [&] { return runtime->snapshot(second)["authorization"].value("state", "") == "awaiting_qr_confirmation"; });
  ASSERT_TRUE((runtime->snapshot(second)["authorization"].value("qr_link", "") == "tg://login"));
  transport->emit_state(2,
                        td_api::make_object<td_api::authorizationStateWaitOtherDeviceConfirmation>("tg://refreshed"));
  wait_until([&] { return runtime->snapshot(second)["authorization"].value("qr_link", "") == "tg://refreshed"; });
  transport->emit_state(2, td_api::make_object<td_api::authorizationStateReady>());
  wait_until([&] { return runtime->snapshot(second).contains("telegram_identity"); });
  const auto identity = runtime->snapshot(second)["telegram_identity"];
  ASSERT_TRUE((identity.value("id", "") == "9007199254740000"));
  ASSERT_TRUE((identity.value("first_name", "") == "Ada"));
  ASSERT_TRUE((!identity.contains("phone_number")));
}

TEST_F(RuntimeTest, LogoutAndProxyRevisions) {
  auto logout = command(second);
  logout["revision"] = 2;
  logout["authorization_generation"] = 2;
  logout["lifecycle"] = "logout_pending";
  logout["operation_id"] = "31112233-4455-4677-8899-aabbccddeeff";
  logout["logout_operation_id"] = logout["operation_id"];
  ASSERT_TRUE((!runtime->logout(second, logout).value("completed", false)));
  ASSERT_EQ(runtime->snapshot(second).value("target_revision", 0), 2);
  ASSERT_EQ(runtime->snapshot(second).value("applied_revision", 0), 1);
  ASSERT_EQ(registry->read(second)->authorization_generation, 2);
  wait_until([&] { return runtime->snapshot(second).value("authorization_state", "") == "closed"; });
  ASSERT_TRUE((runtime->logout(second, logout).value("completed", false)));
  ASSERT_EQ(runtime->snapshot(second).value("applied_revision", 0), 2);
  auto proxy_update = logout;
  proxy_update["revision"] = 3;
  proxy_update["effective_config_id"] = "51112233-4455-4677-8899-aabbccddeeff";
  proxy_update["lifecycle"] = "active";
  proxy_update["operation_id"] = "41112233-4455-4677-8899-aabbccddeeff";
  proxy_update.erase("logout_operation_id");
  proxy_update["proxy"] = nlohmann::json{{"id", "71112233-4455-4677-8899-aabbccddeeff"},
                                         {"mode", "http"},
                                         {"host", "proxy.example"},
                                         {"port", 8080},
                                         {"username", "proxy-user"},
                                         {"password", "proxy-password"},
                                         {"http_only", true}};
  ASSERT_TRUE((runtime->update_proxy(second, proxy_update).value("completed", false)));
  ASSERT_TRUE((runtime->snapshot(second).value("effective_config_id", "") ==
               proxy_update["effective_config_id"].get<std::string>()));
  auto direct_update = proxy_update;
  direct_update["revision"] = 4;
  direct_update["effective_config_id"] = "61112233-4455-4677-8899-aabbccddeeff";
  direct_update["operation_id"] = "61112233-4455-4677-8899-aabbccddeefe";
  direct_update["proxy"] = nlohmann::json{{"mode", "direct"}};
  const auto sends_before = transport->sent();
  const auto closes_before = std::count_if(sends_before.begin(), sends_before.end(),
                                           [](const auto &sent) { return sent.second == td_api::close::ID; });
  ASSERT_TRUE((runtime->update_proxy(second, direct_update).value("completed", false)));
  const auto sends_after = transport->sent();
  const auto closes_after = std::count_if(sends_after.begin(), sends_after.end(),
                                          [](const auto &sent) { return sent.second == td_api::close::ID; });
  ASSERT_EQ(closes_after, closes_before);
  ASSERT_TRUE((runtime->snapshot(second).value("effective_config_id", "") ==
               direct_update["effective_config_id"].get<std::string>()));
  auto stale_proxy = proxy_update;
  stale_proxy["revision"] = 2;
  bool stale_proxy_rejected = false;
  try {
    static_cast<void>(runtime->update_proxy(second, stale_proxy));
  } catch (const std::runtime_error &error) {
    stale_proxy_rejected = std::string(error.what()) == "operation.conflict";
  }
  ASSERT_TRUE((stale_proxy_rejected));
}

TEST_F(RuntimeTest, FailedProxyActivationSerializesRetries) {
  auto failing_proxy = command(third);
  failing_proxy["proxy"] = nlohmann::json{{"id", "81112233-4455-4677-8899-aabbccddeeff"},
                                          {"mode", "http"},
                                          {"host", "bad-proxy.example"},
                                          {"port", 8080},
                                          {"http_only", true}};
  transport->set_fail_add_proxy(true);
  transport->set_suppress_close_updates(true);
  const auto sent_before_failure = transport->sent().size();
  auto failed_reconcile = std::async(std::launch::async, [&] { return runtime->reconcile(third, failing_proxy); });
  std::int32_t closing_client = 0;
  wait_until([&] {
    const auto requests = transport->sent();
    const auto close = std::find_if(requests.begin() + static_cast<std::ptrdiff_t>(sent_before_failure), requests.end(),
                                    [](const auto &item) { return item.second == td_api::close::ID; });
    if (close == requests.end())
      return false;
    closing_client = close->first;
    return true;
  });
  ASSERT_TRUE((runtime->reconcile(third, failing_proxy).value("code", "") == "operation.conflict"));
  transport->emit_state(closing_client, td_api::make_object<td_api::authorizationStateClosed>());
  ASSERT_TRUE((failed_reconcile.get().value("code", "") == "configuration.invalid"));
  const auto failed_activation = transport->sent();
  ASSERT_TRUE((std::count_if(failed_activation.begin() + static_cast<std::ptrdiff_t>(sent_before_failure),
                             failed_activation.end(),
                             [](const auto &item) { return item.second == td_api::setNetworkType::ID; }) == 1));
  transport->set_fail_add_proxy(false);
  transport->set_suppress_close_updates(false);
  ASSERT_TRUE((runtime->reconcile(third, failing_proxy).value("runtime_available", false)));
}

TEST_F(RuntimeTest, RemovalIsIdempotentAndTombstoned) {
  auto remove = command(first);
  remove["revision"] = 2;
  remove["lifecycle"] = "removing";
  remove["operation_id"] = "21112233-4455-4677-8899-aabbccddeeff";
  ASSERT_TRUE((runtime->remove(first, remove).value("completed", false)));
  ASSERT_TRUE((runtime->remove(first, remove).value("completed", false)));
  ASSERT_TRUE((registry->read(first)->tombstone));
  bool rejected_tombstone = false;
  try {
    static_cast<void>(runtime->reconcile(first, remove));
  } catch (const std::runtime_error &error) {
    rejected_tombstone = std::string(error.what()) == "account.gone";
  }
  ASSERT_TRUE((rejected_tombstone));
  runtime->stop();
}

TEST_F(RuntimeTest, DiscoveredLifecycleIntentsResume) {
  runtime->stop();
  registry->ensure_account_directories(interrupted_logout);
  telebezel::AccountManifest logout_manifest{1,
                                             interrupted_logout,
                                             generation,
                                             false,
                                             1,
                                             1,
                                             "logout_pending",
                                             "81112233-4455-4677-8899-aabbccddeeff",
                                             false,
                                             nullptr,
                                             "",
                                             "intent"};
  registry->write(
      logout_manifest,
      nlohmann::json{{"id", "51112233-4455-4677-8899-aabbccddeeff"}, {"mode", "direct"}, {"http_only", false}});
  registry->ensure_account_directories(interrupted_remove);
  telebezel::AccountManifest remove_manifest{1,          interrupted_remove,
                                             generation, false,
                                             1,          1,
                                             "removing", "91112233-4455-4677-8899-aabbccddeeff",
                                             false,      nullptr,
                                             "",         "closing"};
  registry->write(
      remove_manifest,
      nlohmann::json{{"id", "51112233-4455-4677-8899-aabbccddeeff"}, {"mode", "direct"}, {"http_only", false}});

  runtime->start();
  auto resumed_logout = command(interrupted_logout);
  resumed_logout["lifecycle"] = "logout_pending";
  resumed_logout["operation_id"] = logout_manifest.operation_id;
  resumed_logout["logout_operation_id"] = logout_manifest.operation_id;
  const auto before_resumed_logout = transport->sent();
  const auto logout_requests_before = std::count_if(before_resumed_logout.begin(), before_resumed_logout.end(),
                                                    [](const auto &item) { return item.second == td_api::logOut::ID; });
  ASSERT_TRUE((!runtime->logout(interrupted_logout, resumed_logout).value("completed", false)));
  wait_until([&] { return runtime->snapshot(interrupted_logout).value("authorization_state", "") == "closed"; });
  const auto after_resumed_logout = transport->sent();
  ASSERT_TRUE((std::count_if(after_resumed_logout.begin(), after_resumed_logout.end(), [](const auto &item) {
                 return item.second == td_api::logOut::ID;
               }) == logout_requests_before + 1));
  ASSERT_TRUE((runtime->logout(interrupted_logout, resumed_logout).value("completed", false)));

  auto resumed_remove = command(interrupted_remove);
  resumed_remove["lifecycle"] = "removing";
  resumed_remove["operation_id"] = remove_manifest.operation_id;
  ASSERT_TRUE((runtime->remove(interrupted_remove, resumed_remove).value("completed", false)));
  ASSERT_TRUE((registry->read(interrupted_remove)->tombstone));
}

TEST_F(RuntimeTest, MissingProxyRequiresConfiguration) {
  auto id_only = command(missing_proxy);
  id_only["proxy"] = nlohmann::json{{"id", "a1112233-4455-4677-8899-aabbccddeeff"}};
  ASSERT_TRUE((runtime->reconcile(missing_proxy, id_only).value("code", "") == "configuration.missing"));
  id_only["proxy"] =
      nlohmann::json{{"id", "a1112233-4455-4677-8899-aabbccddeeff"}, {"mode", "direct"}, {"http_only", false}};
  ASSERT_TRUE((runtime->reconcile(missing_proxy, id_only).value("runtime_available", false)));
}
