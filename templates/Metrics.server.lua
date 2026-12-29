-- BlockCrew 앱이 넣는 지표 기록(ServerScriptService 의 Script). 앱의 "성과" 화면이 읽는다.
-- 게임 쪽 연결: 진행 단계는 player:SetAttribute("Stage", n), 개발자 상품 구매는 ServerScriptService.MetricPurchase:Fire(이름, 로벅스)
local Players = game:GetService("Players")
-- 게시 전 place 는 GetDataStore 가 오류를 낸다. 그때도 게임과 이벤트 연결은 살아 있어야 한다(저장은 아래 pcall 에서 실패)
local opened, store = pcall(function()
	return game:GetService("DataStoreService"):GetDataStore("Metrics_v1")
end)
if not opened then
	store = nil -- pcall 이 돌려준 오류 문자열을 저장소로 쓰지 않는다
end
local FLUSH = 60

local pending = {}
local function add(t, key, n)
	t[key] = (t[key] or 0) + n
end
local function bump(group, key, n)
	pending[group] = pending[group] or {}
	add(pending[group], key, n)
end
local function merge(into, from)
	for k, v in from do
		if type(v) == "table" then
			into[k] = merge(into[k] or {}, v)
		else
			add(into, k, v)
		end
	end
	return into
end

local function flush()
	if not store or next(pending) == nil then return end
	local batch = pending
	pending = {}
	local ok, err = pcall(function()
		store:UpdateAsync("d-" .. os.date("!%Y%m%d"), function(old)
			return merge(old or {}, batch)
		end)
	end)
	if not ok then
		merge(pending, batch) -- 다음 주기에 다시 저장
		warn("[Metrics] 저장 실패: " .. tostring(err))
	end
end

local joined = {}
local function onJoin(player)
	joined[player] = os.clock()
	add(pending, "sessions", 1)
	local today = os.time() // 86400
	local kind
	local ok = store ~= nil and pcall(function()
		-- 키에 UserId 가 들어가야 삭제 요청(RTBF) 템플릿 User_{UserId} 가 동작한다
		store:UpdateAsync("User_" .. player.UserId, function(old)
			local rec = old or { first = today }
			kind = nil
			if not old then
				kind = "newPlayers"
			elseif today - rec.first == 1 and not rec.d1 then
				rec.d1, kind = true, "returnD1"
			elseif today - rec.first == 7 and not rec.d7 then
				rec.d7, kind = true, "returnD7"
			end
			return rec, { player.UserId }
		end)
	end)
	if ok and kind then add(pending, kind, 1) end
end

local function onLeave(player)
	if not joined[player] then return end
	add(pending, "playSeconds", math.floor(os.clock() - joined[player]))
	joined[player] = nil
	bump("leaveStage", tostring(player:GetAttribute("Stage") or 0), 1)
end

local function purchase(name, robux)
	bump("purchaseCount", tostring(name), 1)
	bump("purchaseRobux", tostring(name), tonumber(robux) or 0)
end

local Marketplace = game:GetService("MarketplaceService")
Marketplace.PromptGamePassPurchaseFinished:Connect(function(_, passId, bought)
	if not bought then return end
	local ok, info = pcall(function()
		return Marketplace:GetProductInfo(passId, Enum.InfoType.GamePass)
	end)
	purchase(ok and info.Name or passId, ok and info.PriceInRobux or 0)
end)

local event = Instance.new("BindableEvent")
event.Name = "MetricPurchase"
event.Event:Connect(purchase)
event.Parent = game:GetService("ServerScriptService")

Players.PlayerAdded:Connect(onJoin)
Players.PlayerRemoving:Connect(onLeave)
for _, player in Players:GetPlayers() do
	task.spawn(onJoin, player)
end
game:BindToClose(function()
	for _, player in Players:GetPlayers() do
		onLeave(player)
	end
	flush()
end)
task.spawn(function()
	while true do
		task.wait(FLUSH)
		flush()
	end
end)
