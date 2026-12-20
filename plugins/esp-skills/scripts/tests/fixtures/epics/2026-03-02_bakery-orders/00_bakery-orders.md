# Bakery Orders

## Goal

A made-up bakery chain replaces its paper order book with one ordering system, from the oven calendar to the delivery vans.

## Working a Milestone

1. Branch from the latest `main`
2. Ship the milestone with esp-ship, then merge its pull request

Card terminals are tested one at a time, in any order.

## Milestones

### Phase 0: Ground Work

- [ ] [01 Order Ledger Basics](01_order-ledger.md)
- [ ] [02 Price List Import](02_price-list.md) (needs 01)
- [ ] [03 Oven Calendar](03_oven-calendar.md)
- [ ] [04 Daily Bake Sheet](04_bake-sheet.md) (needs 02, 03)
- [ ] [05 Label Printer Bridge](05_label-printer.md) (needs 01)

### Phase 1: Counter Sales

- [ ] [06 Till Sign-In](06_till-sign-in.md)
- [ ] [07 Counter Basket](07_counter-basket.md) (needs 02, 04, 06)
- [ ] [08 Receipt Numbers](08_receipt-numbers.md) (needs 07)
- [ ] [09 Shelf Labels](09_shelf-labels.md) (needs 05)
- [ ] [10 Allergen Cards](10_allergen-cards.md) (needs 09)
- [ ] [11 Labels at the Till](11_till-labels.md) (needs 07, 10)
- [ ] [12 Returns and Refunds](12_refunds.md) (needs 05, 11)
- [ ] [13 Loaf Bundles](13_loaf-bundles.md) (needs 12)
- [ ] [14 End of Day Count](14_day-count.md) (needs 08, 11, 13)
- [ ] [15 Leftover Donations](15_donations.md) (needs 14)
- [ ] [16 Sales Export](16_sales-export.md) (needs 15)
- [ ] [17 Trial Week at One Shop](17_trial-week.md) (needs 16)
- [ ] [17a Trial Week Corrections](17a_trial-corrections.md) (needs 17)
- [ ] [17b Faster Queue Mode](17b_queue-mode.md) (needs 17a)
- [ ] **Owner gate**: opens after 17a and 17b, once seven days of till totals are in the [shop diary](../shop-diary.md)

### Phase 2: Orders Ahead

- [ ] [18 Pickup Slots](18_pickup-slots.md) (needs 17)
- [ ] [19 Slot Overview Board](19_slot-board.md) (needs 18)
- [ ] [20 Deposit Payments](20_deposits.md) (needs 18)
- [ ] [21 Seasonal Menus](21_seasonal-menus.md) (needs 19)
- [ ] [22 Order Change History](22_order-history.md) (needs 20)
- [ ] [23 Menu Templates](23_menu-templates.md) (needs 21)
- [ ] [24 Custom Cakes](24_custom-cakes.md) (needs 17, 23)
- [ ] [25 Cake Message Preview](25_cake-preview.md) (needs 24)
- [ ] [26 Showroom Tablet](26_showroom-tablet.md) (needs 24, 25)

### Phase 3: Deliveries

- [ ] [27 Van Routes](27_van-routes.md) (needs 25)
- [ ] [27a Driver App](27a_driver-app.md) (needs 27)
- [ ] [27b Drop-Off Photos](27b_drop-photos.md) (needs 27a)
- [ ] [27c Crate Tracking](27c_crate-tracking.md) (needs 27b)
- [ ] [28 Route Cost Report](28_route-costs.md) (needs 22, 27)
- [ ] [29 Standing Orders](29_standing-orders.md) (needs 15, 20, 22)
- [ ] [30 Holiday Rush Planner](30_rush-planner.md) (needs 23, 27c, 28, 29)

### Phase 4: More Shops

- [ ] [31 Second Shop Setup](31_second-shop.md) (needs 18)
- [ ] [32 Shared Stock View](32_shared-stock.md) (needs 26, 31)
- [ ] [33 Stock Transfers](33_stock-transfers.md) (needs 32)
- [ ] [34 Regional Price Rules](34_price-rules.md) (needs 25, 30, 32)
- [ ] [35 Franchise Accounts](35_franchise.md) (needs 26, 33)
- [ ] [36 Loyalty Stamps](36_loyalty-stamps.md) (needs 18, 24)

### Phase 5: Wrap Up

- [ ] [37 Yearly Numbers Report](37_yearly-report.md) (needs all)

The milestones run strictly in order: each one starts from the merge of the row above it.

## Decisions

- **Prices are whole cents**: no rounding outside the price list
- **One till, one ledger**: shops never share an open ledger
